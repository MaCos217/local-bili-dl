'use strict';

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { TextDecoder } = require('util');
const biliApi = require('./bili_api');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DEFAULT_DOWNLOADS_DIR = path.join(PROJECT_ROOT, 'downloads');
const DOWNLOADS_DIR = DEFAULT_DOWNLOADS_DIR;
const LOGS_DIR = path.join(PROJECT_ROOT, 'logs');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const TOOLS_DIR = path.join(PROJECT_ROOT, 'tools');
const SESSION_PATH = biliApi.SESSION_PATH;
const SETTINGS_PATH = path.join(PROJECT_ROOT, 'bili-settings.json');

const SERVICE_NAME = 'local-bili-dl';
const HOST = '127.0.0.1';
const PORT = 3460;
const LOGIN_HINT = '请点击页面右上角「扫码登录」登录 B 站账号，以获取高清晰度与字幕';

const MIN_NODE_VERSION = '18.0.0';
const MIN_FFMPEG_VERSION = '5.0.0';
const MAX_LINE_LENGTH = 4000;
const MAX_LOG_TEXT = 256 * 1024;
const BVID_RE = /^BV1[1-9A-HJ-NP-Za-km-z]{9}$/;
const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;

const ARCHIVE_CATEGORIES = Object.freeze({
  videos: 'videos',
  danmaku: 'danmaku',
  subtitles: 'subtitles',
});

const QUALITY_PRESETS = Object.freeze({
  default: '默认最高（杜比 / HDR / 8K / 4K）',
  '4k': '4K 超清优先',
  '1080p60': '1080P 高帧率优先',
  '1080p_high': '1080P 高码率优先',
  '1080p': '1080P 高清优先',
  '720p': '720P 高清优先',
  '480p': '480P 清晰优先',
});

function nowIso() {
  return new Date().toISOString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stripAnsi(text) {
  return String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function cleanOneLine(text, max = 800) {
  const value = stripAnsi(String(text || '')).replace(/\r/g, '').replace(/\n+/g, ' | ').trim();
  return value.length > max ? `${value.slice(0, max)}...` : value;
}

function decodeBytes(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || '');
  if (buf.length === 0) return '';

  try {
    if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(buf.subarray(3));
    }
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(buf.subarray(2));
    }
    if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(buf.subarray(2));
    }
  } catch (_) {
    // Fall through to encoding probes below.
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    // Windows console output may be GBK/GB18030.
  }

  for (const encoding of ['gb18030', 'gbk']) {
    try {
      return new TextDecoder(encoding).decode(buf);
    } catch (_) {
      // Try next decoder.
    }
  }
  return buf.toString('utf8');
}

function parseVersion(text) {
  const match = String(text || '').match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
  return match ? match[1] : null;
}

function versionParts(version) {
  const core = String(version || '').replace(/^v/i, '').split('-')[0];
  return core.split('.').slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
}

function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch (_) {
    return false;
  }
}

function findInDirs(dirs, names) {
  for (const dir of dirs) {
    if (!dir) continue;
    const cleanDir = dir.replace(/^"|"$/g, '');
    for (const name of names) {
      const candidate = path.join(cleanDir, name);
      if (isFile(candidate)) return path.resolve(candidate);
    }
  }
  return null;
}

function resolveBinaryFromCustomPath(customPath, name) {
  if (!customPath || typeof customPath !== 'string') return null;
  const trimmed = customPath.trim();
  if (!trimmed || trimmed.includes('\0') || !path.isAbsolute(trimmed)) return null;
  const resolved = path.resolve(trimmed);
  const names = process.platform === 'win32' ? [`${name}.exe`, name] : [name];
  try {
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) {
      return findInDirs([resolved, path.join(resolved, 'bin')], names);
    }
    if (stat.isFile()) {
      if (name === 'ffmpeg') return resolved;
      return findInDirs([path.dirname(resolved)], names);
    }
  } catch (_) {
    return null;
  }
  return null;
}

function findBinary(name) {
  const customFfmpeg = readRawSettings().ffmpegPath;
  if (customFfmpeg) {
    const customHit = resolveBinaryFromCustomPath(customFfmpeg, name);
    if (customHit) return customHit;
  }
  const names = process.platform === 'win32' ? [`${name}.exe`, name] : [name];
  const localDirs = [TOOLS_DIR, path.join(TOOLS_DIR, 'bin')];
  const localHit = findInDirs(localDirs, names);
  if (localHit) return localHit;
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return findInDirs(pathDirs, names);
}

function normalizeJobId(value) {
  if (typeof value === 'string' && JOB_ID_RE.test(value)) return value;
  return crypto.randomUUID();
}

function spawnCapture(command, args, options = {}) {
  const {
    cwd = PROJECT_ROOT,
    env = process.env,
    timeoutMs = 15000,
    maxBytes = 1024 * 1024,
  } = options;

  return new Promise((resolve) => {
    let child;
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawn(command, args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ code: null, signal: null, stdout: '', stderr: error.message, error, timedOut: false });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (_) { /* ignore */ }
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => {
      if (stdoutBytes >= maxBytes) return;
      const remaining = maxBytes - stdoutBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdout.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= maxBytes) return;
      const remaining = maxBytes - stderrBytes;
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderr.push(slice);
      stderrBytes += slice.length;
    });
    child.once('error', (error) => {
      finish({
        code: null,
        signal: null,
        stdout: decodeBytes(Buffer.concat(stdout)),
        stderr: decodeBytes(Buffer.concat(stderr)) || error.message,
        error,
        timedOut,
      });
    });
    child.once('close', (code, signal) => {
      finish({
        code,
        signal,
        stdout: decodeBytes(Buffer.concat(stdout)),
        stderr: decodeBytes(Buffer.concat(stderr)),
        error: null,
        timedOut,
      });
    });
  });
}

function summarizeProcessFailure(run) {
  if (!run) return '未知错误';
  if (run.error) return cleanOneLine(run.error.message || String(run.error));
  const text = [run.stderr, run.stdout].filter(Boolean).join('\n').trim();
  if (!text) return run.timedOut ? '执行超时' : `退出码 ${run.code}`;
  const lines = stripAnsi(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const important = lines.filter((line) => /exception|error|错误|失败|invalid|no such/i.test(line));
  const picked = (important.length ? important : lines).slice(0, 3).join(' | ');
  return cleanOneLine(picked, 800);
}

async function getFfmpegInfo() {
  const binPath = findBinary('ffmpeg');
  if (!binPath) {
    return {
      available: false,
      path: null,
      version: null,
      meetsMinimum: false,
      error: '未找到 ffmpeg（请安装 FFmpeg 并加入 PATH，或放到项目 tools/ 目录）',
    };
  }
  const run = await spawnCapture(binPath, ['-version'], { timeoutMs: 10000 });
  if (run.code !== 0 || run.error) {
    return {
      available: false,
      path: binPath,
      version: null,
      meetsMinimum: false,
      error: summarizeProcessFailure(run),
    };
  }
  const firstLine = (run.stdout || run.stderr || '').split(/\r?\n/)[0] || '';
  const version = parseVersion(firstLine);
  const meetsMinimum = Boolean(version && compareVersions(version, MIN_FFMPEG_VERSION) >= 0);
  return {
    available: true,
    path: binPath,
    version: version || cleanOneLine(firstLine, 80) || '未知',
    meetsMinimum,
    error: meetsMinimum ? null : `当前版本 ${version || '未知'} 低于推荐版本 ${MIN_FFMPEG_VERSION}`,
  };
}

async function getFfprobeInfo() {
  const binPath = findBinary('ffprobe');
  if (!binPath) {
    return {
      available: false,
      path: null,
      version: null,
      error: '未找到 ffprobe（通常随 FFmpeg 一起安装）',
    };
  }
  const run = await spawnCapture(binPath, ['-version'], { timeoutMs: 10000 });
  if (run.code !== 0 || run.error) {
    return {
      available: false,
      path: binPath,
      version: null,
      error: summarizeProcessFailure(run),
    };
  }
  const firstLine = (run.stdout || run.stderr || '').split(/\r?\n/)[0] || '';
  const version = parseVersion(firstLine);
  return {
    available: true,
    path: binPath,
    version: version || cleanOneLine(firstLine, 80) || '可用',
    error: null,
  };
}

function readRawSettings() {
  const result = { downloadDir: null, ffmpegPath: null };
  try {
    const raw = fs.readFileSync(SETTINGS_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    const dir = parsed && typeof parsed.downloadDir === 'string' ? parsed.downloadDir.trim() : '';
    if (dir && !dir.includes('\0') && path.isAbsolute(dir)) {
      const resolved = path.resolve(dir);
      if (resolved.toLowerCase() !== DEFAULT_DOWNLOADS_DIR.toLowerCase()) {
        result.downloadDir = resolved;
      }
    }
    const ff = parsed && typeof parsed.ffmpegPath === 'string' ? parsed.ffmpegPath.trim() : '';
    if (ff && !ff.includes('\0') && path.isAbsolute(ff)) {
      result.ffmpegPath = path.resolve(ff);
    }
  } catch (_) {
    // Missing or invalid settings file falls back to default.
  }
  return result;
}

function writeRawSettings(next) {
  const payload = {};
  if (next.downloadDir) payload.downloadDir = next.downloadDir;
  if (next.ffmpegPath) payload.ffmpegPath = next.ffmpegPath;
  if (Object.keys(payload).length === 0) {
    try {
      fs.unlinkSync(SETTINGS_PATH);
    } catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
    }
    return;
  }
  payload.updatedAt = nowIso();
  fs.writeFileSync(SETTINGS_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function readSettings() {
  const raw = readRawSettings();
  return {
    downloadDir: raw.downloadDir || DEFAULT_DOWNLOADS_DIR,
    defaultDownloadDir: DEFAULT_DOWNLOADS_DIR,
    isCustom: Boolean(raw.downloadDir),
    ffmpegPath: raw.ffmpegPath || null,
    isCustomFfmpeg: Boolean(raw.ffmpegPath),
  };
}

function getDownloadsDir() {
  return readSettings().downloadDir;
}

function saveDownloadDir(rawPath) {
  const current = readRawSettings();
  if (rawPath === null || rawPath === undefined || (typeof rawPath === 'string' && !rawPath.trim())) {
    writeRawSettings({ ...current, downloadDir: null });
    return readSettings();
  }
  if (typeof rawPath !== 'string') {
    const err = new Error('下载路径必须是字符串');
    err.code = 'INVALID_PATH';
    throw err;
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('\0')) {
    const err = new Error('下载路径包含非法字符');
    err.code = 'INVALID_PATH';
    throw err;
  }
  if (!path.isAbsolute(trimmed)) {
    const err = new Error('请输入完整的绝对路径（例如 D:\\Videos 或 /Users/...）');
    err.code = 'INVALID_PATH';
    throw err;
  }
  const resolved = path.resolve(trimmed);
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) {
      const err = new Error('指定路径已存在且不是文件夹');
      err.code = 'INVALID_PATH';
      throw err;
    }
  } catch (error) {
    if (error && error.code === 'INVALID_PATH') throw error;
    try {
      fs.mkdirSync(resolved, { recursive: true });
    } catch (mkErr) {
      const err = new Error(`无法创建目标文件夹：${cleanOneLine(mkErr.message || String(mkErr))}`);
      err.code = 'INVALID_PATH';
      throw err;
    }
  }

  const isDefault = resolved.toLowerCase() === DEFAULT_DOWNLOADS_DIR.toLowerCase();
  writeRawSettings({ ...current, downloadDir: isDefault ? null : resolved });
  return readSettings();
}

function saveFfmpegPath(rawPath) {
  const current = readRawSettings();
  if (rawPath === null || rawPath === undefined || (typeof rawPath === 'string' && !rawPath.trim())) {
    writeRawSettings({ ...current, ffmpegPath: null });
    return readSettings();
  }
  if (typeof rawPath !== 'string') {
    const err = new Error('FFmpeg 路径必须是字符串');
    err.code = 'INVALID_PATH';
    throw err;
  }
  const trimmed = rawPath.trim().replace(/^"|"$/g, '');
  if (trimmed.includes('\0')) {
    const err = new Error('FFmpeg 路径包含非法字符');
    err.code = 'INVALID_PATH';
    throw err;
  }
  if (!path.isAbsolute(trimmed)) {
    const err = new Error('请输入完整的绝对路径（例如 D:\\Tools\\ffmpeg\\bin\\ffmpeg.exe）');
    err.code = 'INVALID_PATH';
    throw err;
  }
  const resolvedExe = resolveBinaryFromCustomPath(trimmed, 'ffmpeg');
  if (!resolvedExe) {
    const err = new Error('指定路径下未找到 ffmpeg 可执行文件（可直接选择 ffmpeg.exe 或包含它的目录）');
    err.code = 'INVALID_PATH';
    throw err;
  }
  writeRawSettings({ ...current, ffmpegPath: resolvedExe });
  return readSettings();
}

async function pickDownloadDirectory() {
  const current = getDownloadsDir();
  if (process.platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
      'Add-Type -AssemblyName System.Windows.Forms;',
      '[System.Windows.Forms.Application]::EnableVisualStyles();',
      '$owner = New-Object System.Windows.Forms.Form;',
      '$owner.TopMost = $true;',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog;',
      '$dlg.Title = "选择 B 站视频下载保存目录（进入目标文件夹后点击打开）";',
      '$dlg.ValidateNames = $false;',
      '$dlg.CheckFileExists = $false;',
      '$dlg.CheckPathExists = $true;',
      '$dlg.Filter = "文件夹|*.this.directory";',
      '$dlg.FileName = "选择此文件夹";',
      'if ($env:BILI_INITIAL_DIR -and (Test-Path -LiteralPath $env:BILI_INITIAL_DIR)) { $dlg.InitialDirectory = $env:BILI_INITIAL_DIR }',
      '$res = $dlg.ShowDialog($owner);',
      '$owner.Dispose();',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) { $dir = [System.IO.Path]::GetDirectoryName($dlg.FileName); if ($dir) { Write-Output $dir } }',
    ].join(' ');
    const run = await spawnCapture(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { timeoutMs: 180000, env: { ...process.env, BILI_INITIAL_DIR: current } },
    );
    if (run.error) throw new Error(`无法打开文件夹选择器：${cleanOneLine(run.error.message)}`);
    const picked = (run.stdout || '').trim();
    if (!picked) return { canceled: true, path: null };
    return { canceled: false, path: path.resolve(picked) };
  }
  if (process.platform === 'darwin') {
    const run = await spawnCapture(
      'osascript',
      ['-e', 'POSIX path of (choose folder with prompt "选择 B 站视频下载保存目录")'],
      { timeoutMs: 180000 },
    );
    if (run.code !== 0) return { canceled: true, path: null };
    const picked = (run.stdout || '').trim();
    if (!picked) return { canceled: true, path: null };
    return { canceled: false, path: path.resolve(picked) };
  }
  const err = new Error('当前系统请直接手动输入完整文件夹路径');
  err.code = 'UNSUPPORTED_PLATFORM';
  throw err;
}

async function pickFfmpegBinary() {
  const currentBin = findBinary('ffmpeg');
  const initialDir = currentBin ? path.dirname(currentBin) : PROJECT_ROOT;
  if (process.platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
      'Add-Type -AssemblyName System.Windows.Forms;',
      '[System.Windows.Forms.Application]::EnableVisualStyles();',
      '$owner = New-Object System.Windows.Forms.Form;',
      '$owner.TopMost = $true;',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog;',
      '$dlg.Title = "选择 ffmpeg.exe 可执行文件";',
      '$dlg.CheckFileExists = $true;',
      '$dlg.CheckPathExists = $true;',
      '$dlg.Filter = "FFmpeg 可执行文件 (ffmpeg*.exe)|ffmpeg*.exe|可执行文件 (*.exe)|*.exe|所有文件 (*.*)|*.*";',
      'if ($env:BILI_INITIAL_DIR -and (Test-Path -LiteralPath $env:BILI_INITIAL_DIR)) { $dlg.InitialDirectory = $env:BILI_INITIAL_DIR }',
      '$res = $dlg.ShowDialog($owner);',
      '$owner.Dispose();',
      'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.FileName) { Write-Output $dlg.FileName }',
    ].join(' ');
    const run = await spawnCapture(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { timeoutMs: 180000, env: { ...process.env, BILI_INITIAL_DIR: initialDir } },
    );
    if (run.error) throw new Error(`无法打开文件选择器：${cleanOneLine(run.error.message)}`);
    const picked = (run.stdout || '').trim();
    if (!picked) return { canceled: true, path: null };
    return { canceled: false, path: path.resolve(picked) };
  }
  if (process.platform === 'darwin') {
    const run = await spawnCapture(
      'osascript',
      ['-e', 'POSIX path of (choose file with prompt "选择 ffmpeg 可执行文件")'],
      { timeoutMs: 180000 },
    );
    if (run.code !== 0) return { canceled: true, path: null };
    const picked = (run.stdout || '').trim();
    if (!picked) return { canceled: true, path: null };
    return { canceled: false, path: path.resolve(picked) };
  }
  const err = new Error('当前系统请直接手动输入 ffmpeg 完整路径');
  err.code = 'UNSUPPORTED_PLATFORM';
  throw err;
}

async function getEnvironmentInfo() {
  const [ffmpeg, ffprobe] = await Promise.all([getFfmpegInfo(), getFfprobeInfo()]);
  const session = biliApi.getSessionStatus();
  const settings = readSettings();
  const nodeVersion = process.version.replace(/^v/i, '');
  const nodeMeetsMin = compareVersions(nodeVersion, MIN_NODE_VERSION) >= 0;

  const warnings = [];
  if (!nodeMeetsMin) warnings.push(`Node.js ${process.version} 低于最低要求 v${MIN_NODE_VERSION}`);
  if (!ffmpeg.available) warnings.push(ffmpeg.error || 'FFmpeg 不可用');
  else if (!ffmpeg.meetsMinimum) warnings.push(`FFmpeg 版本 ${ffmpeg.version} 低于 ${MIN_FFMPEG_VERSION}`);
  if (!ffprobe.available) warnings.push(ffprobe.error || 'ffprobe 不可用');
  if (!session.loggedIn) warnings.push(LOGIN_HINT);

  return {
    runtime: 'node-native',
    platform: process.platform,
    arch: process.arch,
    node: {
      version: process.version,
      meetsMinimum: nodeMeetsMin,
    },
    ffmpeg,
    ffprobe,
    downloadDir: settings.downloadDir,
    defaultDownloadDir: settings.defaultDownloadDir,
    isCustomDownloadDir: settings.isCustom,
    ffmpegPath: settings.ffmpegPath,
    isCustomFfmpeg: settings.isCustomFfmpeg,
    session: {
      exists: session.exists,
      updatedAt: session.updatedAt,
      fileName: path.basename(SESSION_PATH),
    },
    loggedIn: session.loggedIn,
    loginHint: session.loggedIn ? null : LOGIN_HINT,
    warnings,
    generatedAt: nowIso(),
  };
}

function invalidInput(message) {
  return { ok: false, code: 'INVALID_INPUT', message };
}

function validateInput(raw) {
  if (typeof raw !== 'string') return invalidInput('input 必须是字符串');
  const input = raw.trim();
  if (!input) return invalidInput('请输入 B站视频链接或 BV 号');
  if (input.length > 2048) return invalidInput('输入过长（最多 2048 个字符）');
  if (/[\u0000-\u001f\u007f\s]/.test(input)) return invalidInput('输入中不能包含空白或控制字符');

  if (BVID_RE.test(input)) {
    return { ok: true, kind: 'bv', bvid: input, normalized: input };
  }

  const rootDomain = biliApi.HOST_WWW.replace(/^www\./, '');
  const shortHost = biliApi.HOST_SHORT;
  const httpsProto = ['https', '://'].join('');

  let candidate = input;
  if (
    candidate.toLowerCase().startsWith(`${biliApi.HOST_WWW}/`)
    || candidate.toLowerCase().startsWith(`${rootDomain}/`)
    || candidate.toLowerCase().startsWith(`m.${rootDomain}/`)
    || candidate.toLowerCase().startsWith(`${shortHost}/`)
  ) {
    candidate = `${httpsProto}${candidate}`;
  }

  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (_) {
    return invalidInput('输入不是有效的 BV 号或 B站视频链接');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return invalidInput('仅支持 http/https 的 B站视频链接');
  }
  if (parsed.username || parsed.password) {
    return invalidInput('链接中不允许包含用户名或密码');
  }
  if (parsed.port && parsed.port !== '80' && parsed.port !== '443') {
    return invalidInput('链接端口只能是 80 或 443');
  }

  const host = parsed.hostname.toLowerCase();
  if (host === shortHost) {
    const match = parsed.pathname.match(/^\/([A-Za-z0-9]{4,20})\/?$/);
    if (!match) return invalidInput('短链格式不正确');
    return {
      ok: true,
      kind: 'short-url',
      bvid: null,
      normalized: `${httpsProto}${shortHost}/${match[1]}`,
    };
  }

  if (![biliApi.HOST_WWW, rootDomain, `m.${rootDomain}`].includes(host)) {
    return invalidInput('仅支持 B站视频链接或短链');
  }
  const videoMatch = parsed.pathname.match(/^\/video\/([Bb][Vv]1[1-9A-HJ-NP-Za-km-z]{9})\/?$/);
  if (!videoMatch) {
    return invalidInput('仅支持 /video/BV... 形式的单个视频链接');
  }
  const bvid = `BV${videoMatch[1].slice(2)}`;
  if (!BVID_RE.test(bvid)) return invalidInput('BV 号格式不正确');
  return {
    ok: true,
    kind: 'url',
    bvid,
    normalized: `${httpsProto}${biliApi.HOST_WWW}/video/${bvid}`,
  };
}

function normalizeJobOptions(request) {
  const source = request && typeof request === 'object' ? request : {};
  const rawQuality = typeof source.quality === 'string' ? source.quality.trim() : 'default';
  const quality = Object.prototype.hasOwnProperty.call(QUALITY_PRESETS, rawQuality) ? rawQuality : 'default';
  return {
    allPages: source.allPages === true,
    danmaku: source.danmaku === true,
    subtitle: source.subtitle === true,
    quality,
  };
}

function sanitizeFileName(raw, fallback = 'video', maxLen = 100) {
  const cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  const safe = cleaned || fallback;
  return safe.length > maxLen ? safe.slice(0, maxLen).replace(/[. ]+$/g, '') || fallback : safe;
}

function allocateUniqueBase(dir, baseName, ext) {
  let suffix = '';
  let counter = 1;
  while (fs.existsSync(path.join(dir, `${baseName}${suffix}${ext}`))) {
    suffix = ` (${counter})`;
    counter += 1;
  }
  return {
    suffix,
    fullPath: path.join(dir, `${baseName}${suffix}${ext}`),
  };
}

async function moveFileSafe(src, dest) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  try {
    await fsp.rename(src, dest);
  } catch (error) {
    if (error && error.code === 'EXDEV') {
      await fsp.copyFile(src, dest);
      await fsp.unlink(src);
    } else {
      throw error;
    }
  }
}

async function snapshotMp4(rootDir = DOWNLOADS_DIR) {
  const root = path.resolve(rootDir);
  const files = new Map();

  async function walk(dir) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    await Promise.all(entries.map(async (entry) => {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        return;
      }
      if (!entry.isFile() || !/\.mp4$/i.test(entry.name)) return;
      try {
        const stat = await fsp.stat(fullPath);
        files.set(path.resolve(fullPath), {
          path: path.resolve(fullPath),
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      } catch (_) {
        // File vanished while walking.
      }
    }));
  }

  await walk(root);
  return files;
}

function diffSnapshots(before, after) {
  const changed = [];
  for (const [filePath, current] of after.entries()) {
    const previous = before.get(filePath);
    if (!previous || previous.size !== current.size || previous.mtimeMs !== current.mtimeMs) {
      changed.push(current);
    }
  }
  changed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return changed;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

async function probeFile(filePath, ffprobePath = 'ffprobe') {
  const absolutePath = path.resolve(filePath);
  let size = null;
  try {
    size = (await fsp.stat(absolutePath)).size;
  } catch (_) {
    // Reported below as missing file.
  }

  const result = {
    path: absolutePath,
    size,
    ok: false,
    hasVideo: false,
    hasAudio: false,
    width: null,
    height: null,
    resolution: null,
    videoCodec: null,
    audioCodec: null,
    duration: null,
    formatName: null,
    warnings: [],
  };

  if (size === null) {
    result.warnings.push('文件不存在或无法读取大小');
    return result;
  }

  const run = await spawnCapture(
    ffprobePath,
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', absolutePath],
    { timeoutMs: 60000, maxBytes: 8 * 1024 * 1024 },
  );

  if (run.code !== 0 || run.error) {
    const detail = run.timedOut
      ? 'ffprobe 执行超时'
      : summarizeProcessFailure(run) || `ffprobe 退出码 ${run.code}`;
    result.warnings.push(`ffprobe 执行失败：${detail}`);
    return result;
  }

  let info;
  try {
    info = JSON.parse(run.stdout);
  } catch (_) {
    result.warnings.push('ffprobe 输出不是有效的 JSON');
    return result;
  }

  const streams = Array.isArray(info.streams) ? info.streams : [];
  const format = info.format && typeof info.format === 'object' ? info.format : {};
  const video = streams.find((stream) => (
    stream.codec_type === 'video'
    && !(stream.disposition && Number(stream.disposition.attached_pic) === 1)
  ));
  const audio = streams.find((stream) => stream.codec_type === 'audio');

  result.hasVideo = Boolean(video);
  result.hasAudio = Boolean(audio);
  if (video) {
    result.width = numberOrNull(video.width);
    result.height = numberOrNull(video.height);
    result.resolution = result.width && result.height ? `${result.width}x${result.height}` : null;
    result.videoCodec = video.codec_name || null;
  }
  if (audio) result.audioCodec = audio.codec_name || null;

  let duration = numberOrNull(format.duration);
  if (duration === null && video) duration = numberOrNull(video.duration);
  if (duration === null && audio) duration = numberOrNull(audio.duration);
  result.duration = duration === null ? null : Math.round(duration * 1000) / 1000;
  result.formatName = format.format_name || null;
  if (format.size) result.size = numberOrNull(format.size) ?? result.size;

  if (!result.hasVideo) result.warnings.push('未发现视频流');
  if (!result.hasAudio) result.warnings.push('未发现音频流');
  if (result.duration === null || result.duration <= 0) result.warnings.push('无法读取有效时长');
  result.ok = result.hasVideo && result.hasAudio && result.duration !== null && result.duration > 0;
  return result;
}

function decodeLineStream(onLine) {
  let buffer = Buffer.alloc(0);

  return {
    push(chunk) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : Buffer.from(chunk);
      let newlineIndex;
      while ((newlineIndex = buffer.indexOf(0x0a)) !== -1) {
        let lineBuffer = buffer.subarray(0, newlineIndex);
        buffer = buffer.subarray(newlineIndex + 1);
        if (lineBuffer.length && lineBuffer[lineBuffer.length - 1] === 0x0d) {
          lineBuffer = lineBuffer.subarray(0, -1);
        }
        onLine(decodeBytes(lineBuffer));
      }
      if (buffer.length > 512 * 1024) {
        onLine(decodeBytes(buffer));
        buffer = Buffer.alloc(0);
      }
    },
    flush() {
      if (buffer.length) {
        onLine(decodeBytes(buffer));
        buffer = Buffer.alloc(0);
      }
    },
  };
}

function looksLikeLoginRequired(text) {
  return /尚未登录|未登录|请先登录|请登录|需要登录|清晰度受限|仅提供试看|需要大会员|大会员专享|-101|-10403|not\s+logged\s+in|login\s+required/i.test(String(text || ''));
}

function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => {});
      killer.unref();
      return true;
    } catch (_) {
      return false;
    }
  }
  try {
    process.kill(pid, 'SIGTERM');
    return true;
  } catch (_) {
    return false;
  }
}

function isPathWithinRoot(targetPath, rootPath, allowRoot) {
  const relative = path.relative(rootPath, targetPath);
  const inside = relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  const isRoot = targetPath.toLowerCase() === rootPath.toLowerCase();
  return { ok: inside || (allowRoot && isRoot), isRoot };
}

async function resolveDownloadPath(inputPath, options = {}) {
  const { allowRoot = false, mustExist = true } = options;
  if (typeof inputPath !== 'string' || !inputPath.trim()) {
    const error = new Error('缺少目标路径');
    error.code = 'INVALID_PATH';
    throw error;
  }
  if (inputPath.includes('\0')) {
    const error = new Error('路径包含非法字符');
    error.code = 'INVALID_PATH';
    throw error;
  }

  const activeRoot = path.resolve(getDownloadsDir());
  const defaultRoot = path.resolve(DEFAULT_DOWNLOADS_DIR);
  const roots = activeRoot.toLowerCase() === defaultRoot.toLowerCase()
    ? [activeRoot]
    : [activeRoot, defaultRoot];

  let matchedRoot = null;
  let candidate = null;
  let isRoot = false;
  for (const root of roots) {
    const resolved = path.resolve(root, inputPath);
    const check = isPathWithinRoot(resolved, root, allowRoot);
    if (check.ok) {
      matchedRoot = root;
      candidate = resolved;
      isRoot = check.isRoot;
      break;
    }
  }

  if (!matchedRoot) {
    const error = new Error('目标必须位于已配置的下载目录内');
    error.code = 'PATH_OUTSIDE_DOWNLOADS';
    throw error;
  }

  let stat = null;
  if (mustExist) {
    try {
      stat = await fsp.stat(candidate);
    } catch (_) {
      const error = new Error('目标路径不存在');
      error.code = 'PATH_NOT_FOUND';
      throw error;
    }
  }

  try {
    const realRoot = await fsp.realpath(matchedRoot);
    const realCandidate = stat ? await fsp.realpath(candidate) : candidate;
    const realCheck = isPathWithinRoot(realCandidate, realRoot, allowRoot);
    if (!realCheck.ok) {
      const error = new Error('目标的真实路径位于下载目录外');
      error.code = 'PATH_OUTSIDE_DOWNLOADS';
      throw error;
    }
  } catch (error) {
    if (error.code === 'PATH_OUTSIDE_DOWNLOADS') throw error;
    if (mustExist) {
      const wrapped = new Error('无法校验目标路径');
      wrapped.code = 'PATH_UNVERIFIABLE';
      throw wrapped;
    }
  }

  return { path: candidate, stat, isRoot, root: matchedRoot };
}

function formatMb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function downloadStreamToFile(urls, destPath, label, options) {
  const { session, signal, onLog } = options;
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new Error(`${label}没有可用的下载地址`);
  }

  let lastError = null;
  for (let i = 0; i < urls.length; i += 1) {
    if (signal.aborted) {
      const err = new Error('任务已取消');
      err.name = 'AbortError';
      throw err;
    }
    const url = urls[i];
    if (i > 0) {
      onLog('stdout', `[下载] ${label}切换至备用线路 (${i + 1}/${urls.length})`);
    }
    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: biliApi.buildRequestHeaders({
          session,
          accept: '*/*',
        }),
        signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }
      const totalBytes = Number(response.headers.get('content-length')) || 0;
      let downloaded = 0;
      let lastLogAt = Date.now();
      let lastPct = -1;

      const nodeStream = Readable.fromWeb(response.body);
      nodeStream.on('data', (chunk) => {
        downloaded += chunk.length;
        const now = Date.now();
        if (totalBytes > 0) {
          const pct = Math.min(100, Math.floor((downloaded / totalBytes) * 100));
          if (pct >= lastPct + 15 || (now - lastLogAt) >= 1500) {
            lastPct = pct;
            lastLogAt = now;
            onLog('stdout', `[下载] ${label} ${pct}% (${formatMb(downloaded)} / ${formatMb(totalBytes)})`);
          }
        } else if ((now - lastLogAt) >= 1500) {
          lastLogAt = now;
          onLog('stdout', `[下载] ${label} 已接收 ${formatMb(downloaded)}`);
        }
      });

      const writer = fs.createWriteStream(destPath);
      await pipeline(nodeStream, writer, { signal });
      onLog('stdout', `[下载] ${label}完成（${formatMb(downloaded)}）`);
      return downloaded;
    } catch (error) {
      try { await fsp.unlink(destPath); } catch (_) { /* ignore */ }
      if (signal.aborted || (error && error.name === 'AbortError')) {
        throw error;
      }
      lastError = error;
      onLog('stderr', `[下载] ${label}线路 ${i + 1} 失败：${cleanOneLine(error.message || String(error))}`);
    }
  }
  throw lastError || new Error(`${label}下载失败`);
}

function runFfmpegMux(ffmpegPath, inputs, outputPath, hooks) {
  const { signal, onLog, onChild } = hooks;
  const args = ['-hide_banner', '-loglevel', 'warning', '-y'];
  for (const input of inputs) {
    args.push('-i', input);
  }
  args.push('-c', 'copy', '-movflags', '+faststart', outputPath);

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      const err = new Error('任务已取消');
      err.name = 'AbortError';
      reject(err);
      return;
    }

    let child;
    try {
      child = spawn(ffmpegPath, args, {
        cwd: PROJECT_ROOT,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }

    const pid = Number.isInteger(child.pid) ? child.pid : null;
    if (typeof onChild === 'function') onChild(pid);

    const outDec = decodeLineStream((line) => onLog('stdout', `[ffmpeg] ${line}`));
    const errDec = decodeLineStream((line) => onLog('stderr', `[ffmpeg] ${line}`));
    child.stdout.on('data', (chunk) => outDec.push(chunk));
    child.stderr.on('data', (chunk) => errDec.push(chunk));

    const onAbort = () => {
      if (pid) killProcessTree(pid);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      outDec.flush();
      errDec.flush();
      if (typeof onChild === 'function') onChild(null);
      fn(value);
    };

    child.once('error', (error) => finish(reject, error));
    child.once('close', (code, sig) => {
      if (signal.aborted) {
        const err = new Error('任务已取消');
        err.name = 'AbortError';
        finish(reject, err);
        return;
      }
      if (code !== 0) {
        finish(reject, new Error(`FFmpeg 混流失败（退出码 ${code}${sig ? `，信号 ${sig}` : ''}）`));
        return;
      }
      finish(resolve, { code, signal: sig });
    });
  });
}

function runDownloadTask(request, hooks = {}) {
  let settled = false;
  let cancelRequested = false;
  let activePid = null;
  let logText = '';
  const controller = new AbortController();

  const startedAt = nowIso();
  const jobId = normalizeJobId(request && request.jobId);
  const validation = validateInput(request && request.input);
  const options = normalizeJobOptions(request);
  const rawInput = request && typeof request.input === 'string' ? request.input.trim() : '';

  const makeResult = (fields) => ({
    ok: false,
    input: rawInput,
    normalized: validation.ok ? validation.normalized : null,
    bvid: validation.ok ? validation.bvid : null,
    options,
    status: 'failed',
    message: null,
    error: null,
    needsLogin: false,
    loginHint: null,
    exitCode: null,
    signal: null,
    pid: activePid,
    startedAt,
    finishedAt: null,
    files: [],
    ...fields,
  });

  const emitLog = (stream, rawLine) => {
    let line = stripAnsi(rawLine).replace(/\r/g, '').replace(/\s+$/, '');
    if (!line.trim()) return;
    if (line.length > MAX_LINE_LENGTH) line = `${line.slice(0, MAX_LINE_LENGTH)}...[truncated]`;
    const ts = nowIso();
    logText += `${line}\n`;
    if (logText.length > MAX_LOG_TEXT) logText = logText.slice(-MAX_LOG_TEXT);
    try {
      if (typeof hooks.onLog === 'function') hooks.onLog({ stream, line, ts });
    } catch (_) {
      // Hooks must not crash a download.
    }
  };

  const setActivePid = (pid) => {
    activePid = pid;
    if (pid && typeof hooks.onSpawn === 'function') {
      try { hooks.onSpawn({ pid }); } catch (_) { /* ignore */ }
    }
  };

  const tempDir = path.join(os.tmpdir(), `local-bili-dl-${jobId}`);

  const promise = (async () => {
    try {
      if (!validation.ok) {
        return makeResult({
          error: validation.message,
          message: validation.message,
          finishedAt: nowIso(),
        });
      }
      if (cancelRequested || controller.signal.aborted) {
        return makeResult({ status: 'canceled', message: '任务已取消', finishedAt: nowIso() });
      }

      const [ffmpegInfo, ffprobeInfo] = await Promise.all([getFfmpegInfo(), getFfprobeInfo()]);
      if (!ffmpegInfo.available) {
        const message = ffmpegInfo.error || '未找到 FFmpeg';
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }
      if (!ffprobeInfo.available) {
        const message = ffprobeInfo.error || '未找到 ffprobe';
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }

      const session = biliApi.readSession();
      if (session) {
        emitLog('stdout', '[认证] 已加载本地登录会话（bili-session.json）');
      } else {
        emitLog('stdout', '[认证] 未登录，将以游客身份尝试获取视频流（部分高画质/字幕需先扫码登录）');
      }

      let bvid = validation.bvid;
      if (!bvid && validation.kind === 'short-url') {
        emitLog('stdout', `[解析] 正在解析短链：${validation.normalized}`);
        bvid = await biliApi.resolveShortUrl(validation.normalized, controller.signal);
        emitLog('stdout', `[解析] 短链对应 BV 号：${bvid}`);
      }

      emitLog('stdout', `[解析] 正在获取视频信息：${bvid}`);
      const videoInfo = await biliApi.getVideoInfo(bvid, session, controller.signal);
      emitLog('stdout', `[解析] 标题：${videoInfo.title}（共 ${videoInfo.pages.length} 个分 P）`);

      const targetPages = options.allPages ? videoInfo.pages : videoInfo.pages.slice(0, 1);
      const isMultiPage = targetPages.length > 1;
      const safeTitle = sanitizeFileName(videoInfo.title, bvid, 90);
      const folderName = `${safeTitle} [${videoInfo.bvid}]`;

      const downloadsRoot = getDownloadsDir();
      const videosDir = isMultiPage
        ? path.join(downloadsRoot, ARCHIVE_CATEGORIES.videos, folderName)
        : path.join(downloadsRoot, ARCHIVE_CATEGORIES.videos);
      const danmakuDir = isMultiPage
        ? path.join(downloadsRoot, ARCHIVE_CATEGORIES.danmaku, folderName)
        : path.join(downloadsRoot, ARCHIVE_CATEGORIES.danmaku);
      const subtitlesDir = isMultiPage
        ? path.join(downloadsRoot, ARCHIVE_CATEGORIES.subtitles, folderName)
        : path.join(downloadsRoot, ARCHIVE_CATEGORIES.subtitles);

      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.mkdir(videosDir, { recursive: true });

      const producedMp4Paths = [];

      for (let idx = 0; idx < targetPages.length; idx += 1) {
        if (cancelRequested || controller.signal.aborted) {
          return makeResult({ status: 'canceled', message: '任务已取消', bvid: videoInfo.bvid, finishedAt: nowIso() });
        }

        const pageItem = targetPages[idx];
        const pageTag = `P${String(pageItem.page).padStart(2, '0')}`;
        const pagePrefix = isMultiPage ? `[${pageTag}/${targetPages.length}] ` : '';
        emitLog('stdout', `${pagePrefix}正在请求播放流（cid=${pageItem.cid}，预设=${options.quality}）`);

        const playData = await biliApi.getPlayUrl(videoInfo.bvid, pageItem.cid, session, controller.signal);
        const selected = biliApi.selectDashStreams(playData, options.quality);

        const baseName = isMultiPage
          ? `${pageTag}_${sanitizeFileName(pageItem.part, pageTag, 80)}`
          : folderName;
        const { suffix, fullPath: finalMp4Path } = allocateUniqueBase(videosDir, baseName, '.mp4');
        const tempOutMp4 = path.join(tempDir, `out_${idx}.mp4`);

        if (selected && selected.video) {
          const v = selected.video;
          const a = selected.audio;
          const resText = v.width && v.height ? `${v.width}x${v.height}` : '未知分辨率';
          emitLog('stdout', `${pagePrefix}选中视频流：${v.qualityName} · ${v.codecName} · ${resText}`);
          if (a) {
            emitLog('stdout', `${pagePrefix}选中音频流：${a.qualityName}`);
          } else {
            emitLog('stderr', `${pagePrefix}未发现独立音频流，仅下载视频轨`);
          }

          const tempVideo = path.join(tempDir, `v_${idx}.m4s`);
          const tempAudio = path.join(tempDir, `a_${idx}.m4s`);

          await downloadStreamToFile(v.urls, tempVideo, `${pagePrefix}视频流`, {
            session,
            signal: controller.signal,
            onLog: emitLog,
          });

          const muxInputs = [tempVideo];
          if (a && a.urls.length > 0) {
            await downloadStreamToFile(a.urls, tempAudio, `${pagePrefix}音频流`, {
              session,
              signal: controller.signal,
              onLog: emitLog,
            });
            muxInputs.push(tempAudio);
          }

          emitLog('stdout', `${pagePrefix}正在调用本机 FFmpeg 无损混流…`);
          await runFfmpegMux(ffmpegInfo.path, muxInputs, tempOutMp4, {
            signal: controller.signal,
            onLog: emitLog,
            onChild: setActivePid,
          });

          try { await fsp.unlink(tempVideo); } catch (_) { /* ignore */ }
          try { await fsp.unlink(tempAudio); } catch (_) { /* ignore */ }
        } else if (Array.isArray(playData.durl) && playData.durl.length > 0) {
          const durlItem = playData.durl[0];
          const durlList = [durlItem.url, ...(Array.isArray(durlItem.backup_url) ? durlItem.backup_url : [])].filter(Boolean);
          const tempFlv = path.join(tempDir, `durl_${idx}.flv`);
          emitLog('stdout', `${pagePrefix}视频未提供 DASH 流，回退至单流下载`);
          await downloadStreamToFile(durlList, tempFlv, `${pagePrefix}单流`, {
            session,
            signal: controller.signal,
            onLog: emitLog,
          });
          emitLog('stdout', `${pagePrefix}正在调用本机 FFmpeg 封装 MP4…`);
          await runFfmpegMux(ffmpegInfo.path, [tempFlv], tempOutMp4, {
            signal: controller.signal,
            onLog: emitLog,
            onChild: setActivePid,
          });
          try { await fsp.unlink(tempFlv); } catch (_) { /* ignore */ }
        } else {
          const err = new Error('未找到可下载的音视频流（可能需要扫码登录或大会员权限）');
          err.needsLogin = !session;
          throw err;
        }

        await moveFileSafe(tempOutMp4, finalMp4Path);
        producedMp4Paths.push(finalMp4Path);
        emitLog('stdout', `${pagePrefix}视频已归档：${finalMp4Path}`);

        if (options.danmaku) {
          try {
            emitLog('stdout', `${pagePrefix}正在下载弹幕 XML…`);
            const xmlText = await biliApi.downloadDanmakuXml(pageItem.cid, session, controller.signal);
            await fsp.mkdir(danmakuDir, { recursive: true });
            const xmlPath = path.join(danmakuDir, `${baseName}${suffix}.xml`);
            await fsp.writeFile(xmlPath, xmlText, 'utf8');
            emitLog('stdout', `${pagePrefix}弹幕已归档：${xmlPath}`);
          } catch (dmErr) {
            if (controller.signal.aborted) throw dmErr;
            emitLog('stderr', `${pagePrefix}弹幕下载跳过：${cleanOneLine(dmErr.message || String(dmErr))}`);
          }
        }

        if (options.subtitle) {
          try {
            emitLog('stdout', `${pagePrefix}正在获取字幕列表…`);
            const subs = await biliApi.getSubtitleList(videoInfo.bvid, pageItem.cid, session, controller.signal);
            if (subs.length === 0) {
              emitLog('stdout', `${pagePrefix}该视频暂无可用字幕${session ? '' : '（部分 AI 字幕需先扫码登录）'}`);
            } else {
              await fsp.mkdir(subtitlesDir, { recursive: true });
              for (const sub of subs) {
                const srtText = await biliApi.downloadSubtitleSrt(sub.url, controller.signal);
                if (!srtText) continue;
                const safeLan = sanitizeFileName(sub.lan, 'sub', 24);
                const srtPath = path.join(subtitlesDir, `${baseName}${suffix}.${safeLan}.srt`);
                await fsp.writeFile(srtPath, srtText, 'utf8');
                emitLog('stdout', `${pagePrefix}字幕已归档：${srtPath}`);
              }
            }
          } catch (subErr) {
            if (controller.signal.aborted) throw subErr;
            emitLog('stderr', `${pagePrefix}字幕下载跳过：${cleanOneLine(subErr.message || String(subErr))}`);
          }
        }
      }

      emitLog('stdout', `[验片] 正在使用 ffprobe 校验 ${producedMp4Paths.length} 个视频产物…`);
      const files = [];
      for (const mp4Path of producedMp4Paths) {
        files.push(await probeFile(mp4Path, ffprobeInfo.path));
      }

      const bad = files.filter((f) => !f.ok);
      if (bad.length > 0) {
        const reasons = [...new Set(bad.flatMap((f) => f.warnings))].join('；');
        const error = `有 ${bad.length} 个产物未通过验片${reasons ? `：${reasons}` : ''}`;
        return makeResult({
          ok: false,
          status: 'failed',
          bvid: videoInfo.bvid,
          message: error,
          error,
          exitCode: 1,
          files,
          finishedAt: nowIso(),
        });
      }

      return makeResult({
        ok: true,
        status: 'succeeded',
        bvid: videoInfo.bvid,
        message: `下载完成，共 ${files.length} 个文件通过验片`,
        error: null,
        exitCode: 0,
        files,
        finishedAt: nowIso(),
      });
    } catch (error) {
      if (cancelRequested || controller.signal.aborted || (error && error.name === 'AbortError')) {
        emitLog('stdout', '[取消] 任务已中止');
        return makeResult({
          ok: false,
          status: 'canceled',
          message: '任务已取消',
          error: null,
          exitCode: null,
          finishedAt: nowIso(),
        });
      }
      const message = cleanOneLine(error && error.message ? error.message : String(error));
      const needsLogin = Boolean(error && error.needsLogin) || looksLikeLoginRequired(message);
      emitLog('stderr', `[错误] ${message}`);
      return makeResult({
        ok: false,
        status: 'failed',
        message: needsLogin ? LOGIN_HINT : message,
        error: message,
        needsLogin,
        loginHint: needsLogin ? LOGIN_HINT : null,
        exitCode: 1,
        finishedAt: nowIso(),
      });
    } finally {
      settled = true;
      activePid = null;
      try {
        await fsp.rm(tempDir, { recursive: true, force: true });
      } catch (_) {
        // Best-effort temp cleanup.
      }
    }
  })();

  function cancel() {
    if (settled) return false;
    if (cancelRequested) return true;
    cancelRequested = true;
    controller.abort();
    if (activePid) killProcessTree(activePid);
    return true;
  }

  return {
    promise,
    cancel,
    isSettled: () => settled,
    wasCanceled: () => cancelRequested,
    get pid() {
      return activePid;
    },
  };
}

module.exports = {
  PROJECT_ROOT,
  DEFAULT_DOWNLOADS_DIR,
  DOWNLOADS_DIR,
  LOGS_DIR,
  PUBLIC_DIR,
  TOOLS_DIR,
  SESSION_PATH,
  SETTINGS_PATH,
  SERVICE_NAME,
  HOST,
  PORT,
  LOGIN_HINT,
  MIN_NODE_VERSION,
  MIN_FFMPEG_VERSION,
  ARCHIVE_CATEGORIES,
  QUALITY_PRESETS,
  readSettings,
  getDownloadsDir,
  saveDownloadDir,
  saveFfmpegPath,
  pickDownloadDirectory,
  pickFfmpegBinary,
  getEnvironmentInfo,
  getFfmpegInfo,
  getFfprobeInfo,
  generateLoginQrCode: biliApi.generateLoginQrCode,
  pollLoginQrCode: biliApi.pollLoginQrCode,
  logout: biliApi.logout,
  validateInput,
  normalizeJobOptions,
  snapshotMp4,
  diffSnapshots,
  probeFile,
  runDownloadTask,
  resolveDownloadPath,
  killProcessTree,
  looksLikeLoginRequired,
  decodeBytes,
  parseVersion,
  compareVersions,
  stripAnsi,
  cleanOneLine,
  sleep,
};
