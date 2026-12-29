'use strict';

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const bili = require('./core/bili');

const LOG_FILE = path.join(bili.LOGS_DIR, 'server.log');
const PID_FILE = path.join(bili.LOGS_DIR, 'server.pid');
const STDIO_LOGGED = process.env.BILI_STDIO_LOG === '1';
const MAX_BODY_BYTES = 64 * 1024;
const MAX_JOB_EVENTS = 5000;
const MAX_JOBS = 200;
const ALLOWED_HOSTS = new Set([`127.0.0.1:${bili.PORT}`, `localhost:${bili.PORT}`]);
const ALLOWED_ORIGINS = new Set([
  `http://127.0.0.1:${bili.PORT}`,
  `http://localhost:${bili.PORT}`,
]);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

const jobs = new Map();
const jobOrder = [];
const queue = [];
let currentJob = null;
let shuttingDown = false;
let server = null;

function ensureRuntimeDirs() {
  fs.mkdirSync(bili.LOGS_DIR, { recursive: true });
  fs.mkdirSync(bili.DOWNLOADS_DIR, { recursive: true });
}

function log(level, message) {
  const line = `[${new Date().toISOString()}] [${level}] ${String(message).replace(/\r/g, '').replace(/\n/g, ' | ')}`;
  if (!STDIO_LOGGED) {
    try {
      fs.mkdirSync(bili.LOGS_DIR, { recursive: true });
      fs.appendFileSync(LOG_FILE, `${line}\n`, 'utf8');
    } catch (_) {
      // Logging must not crash the service.
    }
  }
  if (level === 'ERROR') console.error(line);
  else if (level === 'WARN') console.warn(line);
  else console.log(line);
}

function writePidFile() {
  ensureRuntimeDirs();
  fs.writeFileSync(PID_FILE, `${process.pid}\n`, 'utf8');
}

function removePidFile() {
  try {
    const raw = fs.readFileSync(PID_FILE, 'utf8').trim();
    if (raw === String(process.pid)) fs.unlinkSync(PID_FILE);
  } catch (_) {
    // Missing or unreadable PID files are harmless during cleanup.
  }
}

function publicJob(job) {
  return {
    id: job.id,
    input: job.input,
    normalized: job.normalized,
    bvid: job.bvid,
    options: { ...job.options },
    status: job.status,
    createdAt: job.createdAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    updatedAt: job.updatedAt,
    cancelRequested: job.cancelRequested,
    exitCode: job.exitCode,
    needsLogin: job.needsLogin,
    loginHint: job.loginHint,
    message: job.message,
    error: job.error,
    files: job.files.map((file) => ({ ...file, warnings: [...(file.warnings || [])] })),
  };
}

function formatSse(event) {
  return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.payload)}\n\n`;
}

function addEvent(job, type, payload) {
  if (job.doneEmitted) return null;
  const at = payload && payload.at ? payload.at : new Date().toISOString();
  const event = {
    id: job.nextEventId,
    type,
    payload: { jobId: job.id, ...payload, at },
  };
  job.nextEventId += 1;
  job.events.push(event);
  if (job.events.length > MAX_JOB_EVENTS) {
    job.events.splice(0, job.events.length - MAX_JOB_EVENTS);
  }
  const frame = formatSse(event);
  for (const client of job.sseClients) {
    try {
      client.write(frame);
    } catch (_) {
      // The close handler removes the dead client.
    }
  }
  return event;
}

function pruneJobs() {
  if (jobOrder.length <= MAX_JOBS) return;
  for (const id of [...jobOrder]) {
    if (jobOrder.length <= MAX_JOBS) break;
    const job = jobs.get(id);
    if (!job || job.status === 'queued' || job.status === 'running') continue;
    jobs.delete(id);
    const index = jobOrder.indexOf(id);
    if (index >= 0) jobOrder.splice(index, 1);
  }
}

function finishJob(job, result, thrown) {
  if (job.doneEmitted || job.finishing) return;
  job.finishing = true;

  const value = result && typeof result === 'object' ? result : {};
  const finishedAt = value.finishedAt || new Date().toISOString();
  const status = value.status || 'failed';

  job.status = status;
  job.finishedAt = finishedAt;
  job.updatedAt = finishedAt;
  job.exitCode = Number.isInteger(value.exitCode) ? value.exitCode : null;
  job.needsLogin = value.needsLogin === true;
  job.loginHint = value.needsLogin === true ? bili.LOGIN_HINT : null;
  job.message = value.message || null;
  job.error = value.error || (thrown ? bili.cleanOneLine(thrown.message || String(thrown)) : null);
  job.files = Array.isArray(value.files)
    ? value.files.map((file) => ({ ...file, warnings: [...(file.warnings || [])] }))
    : [];
  if (status === 'canceled') job.cancelRequested = true;

  addEvent(job, 'status', {
    status: job.status,
    message: job.message,
    error: job.error,
    cancelRequested: job.cancelRequested,
  });
  addEvent(job, 'probe', { files: job.files });
  addEvent(job, 'done', {
    status: job.status,
    exitCode: job.exitCode,
    needsLogin: job.needsLogin,
    loginHint: job.loginHint,
    message: job.message,
    error: job.error,
    files: job.files,
    finishedAt: job.finishedAt,
  });

  job.doneEmitted = true;
  job.finishing = false;
  job.handle = null;
  for (const client of [...job.sseClients]) {
    try { client.end(); } catch (_) { /* ignore */ }
  }
  job.sseClients.clear();
  if (currentJob === job) currentJob = null;

  log('INFO', `[job ${job.id}] finished status=${job.status} exitCode=${job.exitCode}${job.error ? ` error=${job.error}` : ''}`);
  pruneJobs();
  pumpQueue();
}

function startJob(job) {
  const startedAt = new Date().toISOString();
  job.status = 'running';
  job.startedAt = startedAt;
  job.updatedAt = startedAt;
  job.message = '开始下载';
  job.error = null;
  addEvent(job, 'status', {
    status: 'running',
    message: job.message,
    error: null,
    cancelRequested: false,
  });
  log('INFO', `[job ${job.id}] start input=${job.normalized} quality=${job.options.quality || 'default'} pages=${job.options.allPages ? 'all' : '1'} danmaku=${job.options.danmaku} subtitle=${job.options.subtitle}`);

  let handle;
  try {
    handle = bili.runDownloadTask(
      { jobId: job.id, input: job.normalized, ...job.options },
      {
        onSpawn: ({ pid }) => {
          job.pid = pid;
        },
        onLog: ({ stream, line, ts }) => {
          addEvent(job, 'log', { stream, line, at: ts });
          log(stream === 'stderr' ? 'WARN' : 'INFO', `[job ${job.id}] [${stream}] ${line}`);
        },
      },
    );
  } catch (error) {
    finishJob(job, {
      status: 'failed',
      error: bili.cleanOneLine(error && error.message ? error.message : String(error)),
      finishedAt: new Date().toISOString(),
      files: [],
    }, error);
    return;
  }

  job.handle = handle;
  handle.promise
    .then((result) => finishJob(job, result, null))
    .catch((error) => finishJob(job, {
      status: 'failed',
      error: bili.cleanOneLine(error && error.message ? error.message : String(error)),
      finishedAt: new Date().toISOString(),
      files: [],
    }, error));
}

function pumpQueue() {
  if (shuttingDown || currentJob) return;
  while (queue.length > 0) {
    const id = queue.shift();
    const job = jobs.get(id);
    if (!job || job.status !== 'queued') continue;
    currentJob = job;
    startJob(job);
    return;
  }
}

function createJob(validated, rawInput, options) {
  const now = new Date().toISOString();
  const job = {
    id: crypto.randomUUID(),
    input: rawInput.trim(),
    normalized: validated.normalized,
    bvid: validated.bvid || null,
    options: { ...options },
    status: 'queued',
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    updatedAt: now,
    cancelRequested: false,
    exitCode: null,
    needsLogin: false,
    loginHint: null,
    message: '任务已入队',
    error: null,
    files: [],
    events: [],
    nextEventId: 1,
    sseClients: new Set(),
    handle: null,
    pid: null,
    doneEmitted: false,
    finishing: false,
  };
  jobs.set(job.id, job);
  jobOrder.push(job.id);
  queue.push(job.id);
  addEvent(job, 'status', {
    status: 'queued',
    message: job.message,
    error: null,
    cancelRequested: false,
  });
  log('INFO', `[job ${job.id}] queued input=${job.normalized}`);
  pumpQueue();
  return job;
}

function cancelJob(job) {
  if (job.status === 'queued') {
    job.cancelRequested = true;
    job.updatedAt = new Date().toISOString();
    finishJob(job, {
      status: 'canceled',
      message: '任务在排队阶段被取消',
      error: null,
      finishedAt: new Date().toISOString(),
      files: [],
      needsLogin: false,
      exitCode: null,
    }, null);
    return { ok: true, job };
  }

  if (job.status === 'running') {
    if (job.cancelRequested) return { ok: true, job };
    if (!job.handle) {
      return { ok: false, status: 409, code: 'NOT_CANCELABLE', message: '任务尚未进入可取消阶段' };
    }
    const accepted = job.handle.cancel();
    if (!accepted) {
      return { ok: false, status: 409, code: 'NOT_CANCELABLE', message: '任务正在收尾，已无法取消' };
    }
    job.cancelRequested = true;
    job.updatedAt = new Date().toISOString();
    job.message = '已请求取消，正在结束进程树';
    addEvent(job, 'status', {
      status: 'running',
      message: job.message,
      error: null,
      cancelRequested: true,
    });
    log('INFO', `[job ${job.id}] cancel requested pid=${job.pid}`);
    return { ok: true, job };
  }

  return { ok: false, status: 409, code: 'NOT_CANCELABLE', message: '任务已结束，无法取消' };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(body);
}

function sendError(res, status, code, message, extraHeaders = {}) {
  sendJson(res, status, { ok: false, error: { code, message } }, extraHeaders);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end(body);
}

function methodNotAllowed(res, allowed) {
  sendError(res, 405, 'METHOD_NOT_ALLOWED', `此路径只支持 ${allowed.join(', ')}`, { Allow: allowed.join(', ') });
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  let tooLarge = false;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      tooLarge = true;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) throw new HttpError(413, 'BODY_TOO_LARGE', `请求体过大（上限 ${maxBytes} 字节）`);

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) throw new HttpError(400, 'INVALID_JSON', '请求体不能为空');
  let body;
  try {
    body = JSON.parse(raw);
  } catch (_) {
    throw new HttpError(400, 'INVALID_JSON', '请求体不是有效的 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'INVALID_JSON', '请求体必须是 JSON 对象');
  }
  return body;
}

function validateJobPayload(body) {
  for (const key of ['allPages', 'danmaku', 'subtitle']) {
    if (body[key] !== undefined && typeof body[key] !== 'boolean') {
      throw new HttpError(400, 'INVALID_OPTION', `${key} 必须是布尔值`);
    }
  }
  if (body.quality !== undefined) {
    if (typeof body.quality !== 'string' || !Object.prototype.hasOwnProperty.call(bili.QUALITY_PRESETS, body.quality.trim())) {
      throw new HttpError(400, 'INVALID_OPTION', 'quality 必须是受支持的画质档位');
    }
  }
  const validation = bili.validateInput(body.input);
  if (!validation.ok) {
    throw new HttpError(400, 'INVALID_INPUT', validation.message);
  }
  return {
    validation,
    options: bili.normalizeJobOptions(body),
    rawInput: body.input.trim(),
  };
}

function findJobForRoute(rawId) {
  const job = jobs.get(rawId);
  if (!job) throw new HttpError(404, 'JOB_NOT_FOUND', '未找到该任务');
  return job;
}

function handleJobEvents(req, res, job, url) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.flushHeaders?.();
  res.write('retry: 1500\n\n');

  const headerValue = req.headers['last-event-id'];
  const queryValue = url.searchParams.get('lastEventId');
  const requestedId = Number(Array.isArray(headerValue) ? headerValue[0] : (headerValue ?? queryValue ?? 0));
  const lastEventId = Number.isFinite(requestedId) && requestedId > 0 ? Math.floor(requestedId) : 0;

  for (const event of job.events) {
    if (event.id > lastEventId) res.write(formatSse(event));
  }
  if (job.doneEmitted) {
    res.end();
    return;
  }

  job.sseClients.add(res);
  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      try { res.write(`: heartbeat ${Date.now()}\n\n`); } catch (_) { /* ignore */ }
    }
  }, 15000);
  heartbeat.unref?.();

  const cleanup = () => {
    clearInterval(heartbeat);
    job.sseClients.delete(res);
  };
  res.on('close', cleanup);
  res.on('error', cleanup);
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    methodNotAllowed(res, ['GET', 'HEAD']);
    return;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch (_) {
    sendError(res, 400, 'BAD_PATH', '路径编码不合法');
    return;
  }
  if (decoded.includes('\0')) {
    sendError(res, 400, 'BAD_PATH', '路径包含非法字符');
    return;
  }

  let relative = decoded.replace(/^\/+/, '');
  if (!relative || relative.endsWith('/')) relative += 'index.html';

  const root = path.resolve(bili.PUBLIC_DIR);
  let target = path.resolve(root, relative);
  let relativeToRoot = path.relative(root, target);
  if (relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
    sendError(res, 404, 'NOT_FOUND', '资源不存在');
    return;
  }

  let stat;
  try {
    stat = await fsp.stat(target);
    if (stat.isDirectory()) {
      target = path.join(target, 'index.html');
      stat = await fsp.stat(target);
      relativeToRoot = path.relative(root, target);
    }
  } catch (_) {
    sendError(res, 404, 'NOT_FOUND', '资源不存在');
    return;
  }
  if (!stat.isFile() || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
    sendError(res, 404, 'NOT_FOUND', '资源不存在');
    return;
  }

  try {
    const realRoot = await fsp.realpath(root);
    const realTarget = await fsp.realpath(target);
    const realRelative = path.relative(realRoot, realTarget);
    if (realRelative.startsWith('..') || path.isAbsolute(realRelative)) {
      sendError(res, 404, 'NOT_FOUND', '资源不存在');
      return;
    }
  } catch (_) {
    sendError(res, 404, 'NOT_FOUND', '资源不存在');
    return;
  }

  let body;
  try {
    body = await fsp.readFile(target);
  } catch (_) {
    sendError(res, 404, 'NOT_FOUND', '资源不存在');
    return;
  }
  const contentType = MIME_TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': String(body.length),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function openExplorerWindow(targetInfo) {
  return new Promise((resolve, reject) => {
    let cmd;
    let args;
    if (process.platform === 'win32') {
      cmd = 'explorer.exe';
      args = targetInfo.stat.isFile() ? ['/select,', targetInfo.path] : [targetInfo.path];
    } else if (process.platform === 'darwin') {
      cmd = 'open';
      args = targetInfo.stat.isFile() ? ['-R', targetInfo.path] : [targetInfo.path];
    } else if (process.platform === 'linux') {
      cmd = 'xdg-open';
      args = [targetInfo.stat.isFile() ? path.dirname(targetInfo.path) : targetInfo.path];
    } else {
      const error = new Error('当前操作系统不支持自动打开文件管理器');
      error.code = 'UNSUPPORTED_PLATFORM';
      reject(error);
      return;
    }
    let child;
    try {
      child = spawn(cmd, args, {
        shell: false,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

async function handleOpenFolder(body) {
  let targetInfo = null;

  if (Object.prototype.hasOwnProperty.call(body, 'path')) {
    if (typeof body.path !== 'string' || !body.path.trim()) {
      throw new HttpError(400, 'INVALID_PATH', 'path 必须是非空字符串');
    }
    try {
      targetInfo = await bili.resolveDownloadPath(body.path, { allowRoot: false, mustExist: true });
    } catch (error) {
      if (error.code === 'PATH_NOT_FOUND') throw new HttpError(404, 'PATH_NOT_FOUND', error.message);
      throw new HttpError(400, error.code || 'INVALID_PATH', error.message);
    }
    if (!targetInfo.stat.isFile() && !targetInfo.stat.isDirectory()) {
      throw new HttpError(400, 'INVALID_PATH', '目标既不是文件也不是目录');
    }
  } else if (Object.prototype.hasOwnProperty.call(body, 'jobId')) {
    if (typeof body.jobId !== 'string' || !body.jobId.trim()) {
      throw new HttpError(400, 'INVALID_JOB_ID', 'jobId 必须是非空字符串');
    }
    const job = findJobForRoute(body.jobId);
    const filePath = job.files.map((file) => file && file.path).find((candidate) => (
      typeof candidate === 'string' && fs.existsSync(candidate)
    ));
    const activeDownloadsDir = bili.getDownloadsDir();
    try {
      fs.mkdirSync(activeDownloadsDir, { recursive: true });
      targetInfo = await bili.resolveDownloadPath(
        filePath || activeDownloadsDir,
        { allowRoot: !filePath, mustExist: true },
      );
    } catch (error) {
      if (error.code === 'PATH_NOT_FOUND') throw new HttpError(404, 'PATH_NOT_FOUND', error.message);
      throw new HttpError(500, 'PATH_UNVERIFIABLE', error.message);
    }
  } else {
    throw new HttpError(400, 'INVALID_REQUEST', '请求体必须包含 path 或 jobId');
  }

  try {
    await openExplorerWindow(targetInfo);
  } catch (error) {
    throw new HttpError(500, 'OPEN_FAILED', `无法打开资源管理器：${bili.cleanOneLine(error.message || String(error))}`);
  }
  return {
    opened: targetInfo.path,
    selected: targetInfo.stat.isFile() === true,
  };
}

async function handleRequest(req, res) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!ALLOWED_HOSTS.has(host)) {
    sendError(res, 403, 'FORBIDDEN_HOST', `Host 必须为 127.0.0.1:${bili.PORT} 或 localhost:${bili.PORT}`);
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && !ALLOWED_ORIGINS.has(String(origin).toLowerCase())) {
    sendError(res, 403, 'FORBIDDEN_ORIGIN', `Origin 必须为 http://127.0.0.1:${bili.PORT} 或 http://localhost:${bili.PORT}`);
    return;
  }

  let url;
  try {
    url = new URL(req.url, `http://${bili.HOST}:${bili.PORT}`);
  } catch (_) {
    sendError(res, 400, 'BAD_URL', '请求地址不合法');
    return;
  }
  const pathname = url.pathname;

  if (pathname === '/api/health') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    sendJson(res, 200, { ok: true, service: bili.SERVICE_NAME, pid: process.pid, port: bili.PORT });
    return;
  }

  if (pathname === '/api/env') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const envInfo = await bili.getEnvironmentInfo();
    sendJson(res, 200, { ok: true, ...envInfo });
    return;
  }

  if (pathname === '/api/auth/qrcode') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    try {
      const qr = await bili.generateLoginQrCode();
      sendJson(res, 200, { ok: true, url: qr.url, qrcodeKey: qr.qrcodeKey });
    } catch (error) {
      sendError(res, 502, 'AUTH_QRCODE_FAILED', bili.cleanOneLine(error.message || String(error)));
    }
    return;
  }

  if (pathname === '/api/auth/qrcode/poll') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const qrcodeKey = url.searchParams.get('qrcodeKey') || url.searchParams.get('qrcode_key') || '';
    if (!qrcodeKey.trim()) {
      sendError(res, 400, 'MISSING_QRCODE_KEY', '缺少 qrcodeKey 参数');
      return;
    }
    try {
      const result = await bili.pollLoginQrCode(qrcodeKey.trim());
      sendJson(res, 200, {
        ok: true,
        status: result.status,
        code: result.code,
        loggedIn: result.loggedIn === true,
        message: result.message,
      });
    } catch (error) {
      sendError(res, 502, 'AUTH_POLL_FAILED', bili.cleanOneLine(error.message || String(error)));
    }
    return;
  }

  if (pathname === '/api/auth/logout') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    bili.logout();
    log('INFO', '已退出 B 站登录并清除本地会话文件');
    sendJson(res, 200, { ok: true, loggedIn: false });
    return;
  }

  if (pathname === '/api/settings') {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    sendJson(res, 200, { ok: true, ...bili.readSettings() });
    return;
  }

  if (pathname === '/api/settings/download-dir') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    const body = await readJsonBody(req, 16 * 1024);
    try {
      const saved = bili.saveDownloadDir(body.downloadDir);
      log('INFO', `下载目录已更新：isCustom=${saved.isCustom}`);
      sendJson(res, 200, { ok: true, ...saved });
    } catch (error) {
      sendError(res, 400, error.code || 'INVALID_PATH', bili.cleanOneLine(error.message || String(error)));
    }
    return;
  }

  if (pathname === '/api/settings/pick-dir') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    try {
      const picked = await bili.pickDownloadDirectory();
      sendJson(res, 200, { ok: true, ...picked });
    } catch (error) {
      const status = error.code === 'UNSUPPORTED_PLATFORM' ? 400 : 500;
      sendError(res, status, error.code || 'PICK_FAILED', bili.cleanOneLine(error.message || String(error)));
    }
    return;
  }

  if (pathname === '/api/settings/ffmpeg-path') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    const body = await readJsonBody(req, 16 * 1024);
    try {
      const saved = bili.saveFfmpegPath(body.ffmpegPath);
      const [ffmpeg, ffprobe] = await Promise.all([bili.getFfmpegInfo(), bili.getFfprobeInfo()]);
      log('INFO', `FFmpeg 路径已更新：isCustomFfmpeg=${saved.isCustomFfmpeg}`);
      sendJson(res, 200, { ok: true, ...saved, ffmpeg, ffprobe });
    } catch (error) {
      sendError(res, 400, error.code || 'INVALID_PATH', bili.cleanOneLine(error.message || String(error)));
    }
    return;
  }

  if (pathname === '/api/settings/pick-ffmpeg') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    try {
      const picked = await bili.pickFfmpegBinary();
      sendJson(res, 200, { ok: true, ...picked });
    } catch (error) {
      const status = error.code === 'UNSUPPORTED_PLATFORM' ? 400 : 500;
      sendError(res, status, error.code || 'PICK_FAILED', bili.cleanOneLine(error.message || String(error)));
    }
    return;
  }

  if (pathname === '/api/jobs') {
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, jobs: [...jobOrder].reverse().map((id) => publicJob(jobs.get(id))).filter(Boolean) });
      return;
    }
    if (req.method === 'POST') {
      const body = await readJsonBody(req);
      const { validation, options, rawInput } = validateJobPayload(body);
      const job = createJob(validation, rawInput, options);
      sendJson(res, 200, { ok: true, job: publicJob(job) });
      return;
    }
    return methodNotAllowed(res, ['GET', 'POST']);
  }

  const cancelMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/cancel$/);
  if (cancelMatch) {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    const id = decodeURIComponent(cancelMatch[1]);
    const job = findJobForRoute(id);
    const outcome = cancelJob(job);
    if (!outcome.ok) {
      sendError(res, outcome.status || 409, outcome.code || 'NOT_CANCELABLE', outcome.message || '无法取消任务');
      return;
    }
    sendJson(res, 200, { ok: true, job: publicJob(job) });
    return;
  }

  const eventsMatch = pathname.match(/^\/api\/jobs\/([^/]+)\/events$/);
  if (eventsMatch) {
    if (req.method !== 'GET') return methodNotAllowed(res, ['GET']);
    const id = decodeURIComponent(eventsMatch[1]);
    const job = findJobForRoute(id);
    handleJobEvents(req, res, job, url);
    return;
  }

  if (pathname === '/api/open-folder') {
    if (req.method !== 'POST') return methodNotAllowed(res, ['POST']);
    const body = await readJsonBody(req, 16 * 1024);
    const result = await handleOpenFolder(body);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (pathname.startsWith('/api/')) {
    sendError(res, 404, 'NOT_FOUND', '接口不存在');
    return;
  }

  await serveStatic(req, res, pathname);
}

function beginShutdown(signal) {
  if (shuttingDown) {
    removePidFile();
    process.exit(1);
  }
  shuttingDown = true;
  log('INFO', `收到 ${signal}，正在停止 local-bili-dl`);

  for (const id of [...queue]) {
    const job = jobs.get(id);
    if (job && job.status === 'queued') {
      job.cancelRequested = true;
      job.updatedAt = new Date().toISOString();
      finishJob(job, {
        status: 'canceled',
        message: '服务正在停止，排队任务已取消',
        error: null,
        finishedAt: new Date().toISOString(),
        files: [],
        needsLogin: false,
        exitCode: null,
      }, null);
    }
  }
  queue.length = 0;

  let finalized = false;
  const finalize = (exitCode) => {
    if (finalized) return;
    finalized = true;
    try { server.close(); } catch (_) { /* ignore */ }
    try { server.closeAllConnections?.(); } catch (_) { /* ignore */ }
    removePidFile();
    log('INFO', `服务已停止（${signal}）`);
    setTimeout(() => process.exit(exitCode), 50);
  };

  const running = currentJob;
  if (running && running.status === 'running' && running.handle) {
    running.cancelRequested = true;
    try { running.handle.cancel(); } catch (_) { /* ignore */ }
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (currentJob !== running) {
        clearInterval(timer);
        finalize(0);
      } else if (Date.now() >= deadline) {
        clearInterval(timer);
        finalize(1);
      }
    }, 50);
    timer.unref?.();
  } else {
    finalize(0);
  }
}

function emergencyCleanup() {
  try {
    if (currentJob && currentJob.pid) {
      if (process.platform === 'win32') {
        spawnSync('taskkill.exe', ['/PID', String(currentJob.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
        });
      } else {
        process.kill(currentJob.pid, 'SIGTERM');
      }
    }
  } catch (_) {
    // Best effort on a fatal error path.
  }
  removePidFile();
}

function main() {
  ensureRuntimeDirs();
  server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error) => {
      if (res.headersSent) {
        try { res.end(); } catch (_) { /* ignore */ }
        return;
      }
      if (error instanceof HttpError) {
        sendError(res, error.status, error.code, error.message);
        return;
      }
      log('ERROR', `request failed: ${error && error.stack ? error.stack : String(error)}`);
      sendError(res, 500, 'INTERNAL_ERROR', '服务内部错误，请查看 logs/server.log');
    });
  });
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 20000;

  server.on('error', (error) => {
    const code = error && error.code ? error.code : 'UNKNOWN';
    if (code === 'EADDRINUSE') {
      log('ERROR', `EADDRINUSE: 无法监听 ${bili.HOST}:${bili.PORT}，端口已被占用。请先停止占用该端口的进程。`);
    } else {
      log('ERROR', `HTTP 服务监听失败 [${code}]：${error && error.message ? error.message : String(error)}`);
    }
    removePidFile();
    process.exitCode = 1;
    try { server.close(); } catch (_) { /* ignore */ }
  });

  server.listen(bili.PORT, bili.HOST, () => {
    try {
      writePidFile();
    } catch (error) {
      log('ERROR', `写入 logs/server.pid 失败：${error.message}`);
      process.exitCode = 1;
      try { server.close(); } catch (_) { /* ignore */ }
      return;
    }
    log('INFO', `${bili.SERVICE_NAME} listening on http://${bili.HOST}:${bili.PORT} pid=${process.pid} cwd=${process.cwd()}`);
  });

  process.on('SIGINT', () => beginShutdown('SIGINT'));
  process.on('SIGTERM', () => beginShutdown('SIGTERM'));
  process.on('SIGHUP', () => beginShutdown('SIGHUP'));
  process.on('exit', removePidFile);
  process.on('uncaughtException', (error) => {
    log('ERROR', `uncaughtException: ${error && error.stack ? error.stack : String(error)}`);
    emergencyCleanup();
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    log('ERROR', `unhandledRejection: ${reason && reason.stack ? reason.stack : String(reason)}`);
  });
}

if (require.main === module) {
  main();
}

module.exports = {
  main,
  // Exported for focused tests without opening the fixed port.
  _internals: {
    finishJob,
    cancelJob,
    validateJobPayload,
    handleOpenFolder,
    formatSse,
    publicJob,
  },
};
