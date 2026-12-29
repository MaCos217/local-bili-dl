'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { TextDecoder } = require('util');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const DOWNLOADS_DIR = path.join(PROJECT_ROOT, 'downloads');
const LOGS_DIR = path.join(PROJECT_ROOT, 'logs');
const CONFIG_PATH = path.join(PROJECT_ROOT, 'BBDown.config');
const PUBLIC_DIR = path.join(PROJECT_ROOT, 'public');
const WSL_BRIDGE_PATH = path.join(PROJECT_ROOT, 'core', 'wsl_bridge.py');

const SERVICE_NAME = 'local-bili-dl';
const HOST = '127.0.0.1';
const PORT = 3460;
const LOGIN_HINT = '请在 WSL2 中手动执行一次 BBDown login 扫码登录';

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
    // Fall through to the encoding probes below.
  }

  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (_) {
    // Windows console output is commonly GBK/GB18030 when redirected.
  }

  for (const encoding of ['gb18030', 'gbk']) {
    try {
      return new TextDecoder(encoding).decode(buf);
    } catch (_) {
      // Try the next decoder.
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

function findOnPath(name) {
  const pathValue = process.env.PATH || '';
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir.replace(/^"|"$/g, ''), name);
    if (isFile(candidate)) return path.resolve(candidate);
  }
  return null;
}

function findExecutable(name) {
  if (process.platform === 'win32') {
    return findOnPath(`${name}.exe`) || findOnPath(name);
  }
  return findOnPath(name);
}

function toWslPath(inputPath) {
  if (typeof inputPath !== 'string' || !inputPath) {
    throw new Error('toWslPath 需要非空路径');
  }
  if (inputPath.startsWith('/')) return inputPath.replace(/\/+$/, '') || '/';
  const absolute = path.win32.resolve(inputPath);
  const parsed = path.win32.parse(absolute);
  if (parsed.root && /^[A-Za-z]:\\?$/.test(parsed.root)) {
    const drive = parsed.root[0].toLowerCase();
    const rest = absolute.slice(2).replace(/\\/g, '/');
    return `/mnt/${drive}${rest.startsWith('/') ? rest : `/${rest}`}`;
  }
  return absolute.replace(/\\/g, '/');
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
    let stdout = [];
    let stderr = [];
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
  const important = lines.filter((line) => /exception|error|错误|失败|blocked|拦截|0x[0-9a-f]+/i.test(line));
  const picked = (important.length ? important : lines).slice(0, 3).join(' | ');
  return cleanOneLine(picked, 800);
}

function parseBridgePayload(run) {
  const text = String(run && run.stdout ? run.stdout : '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (_) {
    return null;
  }
}

function buildWslArgs(distro, bridgeArgs) {
  return [
    '-d', distro,
    '--exec', 'env',
    'LANG=C.UTF-8',
    'LC_ALL=C.UTF-8',
    'PYTHONUTF8=1',
    'PYTHONIOENCODING=utf-8',
    'PYTHONDONTWRITEBYTECODE=1',
    '/usr/bin/python3',
    toWslPath(WSL_BRIDGE_PATH),
    ...bridgeArgs,
  ];
}

function runWslBridge(distro, bridgeArgs, options = {}) {
  return spawnCapture('wsl.exe', buildWslArgs(distro, bridgeArgs), {
    cwd: PROJECT_ROOT,
    env: { ...process.env, WSL_UTF8: '1' },
    timeoutMs: options.timeoutMs || 30000,
    maxBytes: options.maxBytes || 2 * 1024 * 1024,
  });
}

function parseWslDistroList(text) {
  let fallback = null;
  for (const line of String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const marked = /^\s*\*/.test(line);
    const cleaned = line.replace(/^\s*\*\s*/, '').trim();
    const parts = cleaned.split(/\s+/);
    if (parts.length < 3 || !/^\d+$/.test(parts[parts.length - 1])) continue;
    const entry = {
      distro: parts.slice(0, -2).join(' '),
      version: Number(parts[parts.length - 1]),
    };
    if (marked) return entry;
    if (!fallback) fallback = entry;
  }
  return fallback;
}

async function detectWslDistro() {
  const override = String(process.env.BILI_WSL_DISTRO || '').trim();
  if (override) {
    return { distro: override, version: null, source: 'env', error: null };
  }

  const run = await spawnCapture('wsl.exe', ['-l', '-v'], {
    timeoutMs: 15000,
    maxBytes: 256 * 1024,
    env: { ...process.env, WSL_UTF8: '1' },
  });
  if (run.error) {
    return {
      distro: null,
      version: null,
      source: 'auto',
      error: `wsl.exe 不可用：${summarizeProcessFailure(run)}`,
    };
  }
  let entry = parseWslDistroList(run.stdout);
  if (!entry) {
    const names = await spawnCapture('wsl.exe', ['-l', '-q'], {
      timeoutMs: 15000,
      maxBytes: 256 * 1024,
      env: { ...process.env, WSL_UTF8: '1' },
    });
    if (!names.error && names.code === 0) {
      const first = String(names.stdout || '').replace(/^\uFEFF/, '').split(/\r?\n/)
        .map((line) => line.trim()).find(Boolean);
      if (first) entry = { distro: first, version: null };
    }
  }
  if (!entry) {
    return {
      distro: null,
      version: null,
      source: 'auto',
      error: summarizeProcessFailure(run) || 'WSL2 未安装或没有任何 Linux 发行版',
    };
  }
  return { distro: entry.distro, version: entry.version, source: 'auto', error: null };
}

async function inspectWslRuntime() {
  const distroInfo = await detectWslDistro();
  if (!distroInfo.distro) {
    return {
      ok: false,
      distro: distroInfo,
      error: distroInfo.error || 'WSL2 未安装或没有任何 Linux 发行版',
      inspection: null,
    };
  }
  const bridgeArgs = ['inspect'];
  const override = String(process.env.BILI_WSL_BBDOWN_PATH || '').trim();
  if (override) bridgeArgs.push('--bbdown-path', override);
  const run = await runWslBridge(distroInfo.distro, bridgeArgs, {
    timeoutMs: 30000,
    maxBytes: 2 * 1024 * 1024,
  });
  const payload = parseBridgePayload(run);
  if (run.code !== 0 || !payload || payload.ok !== true) {
    return {
      ok: false,
      distro: distroInfo,
      error: (payload && payload.error) || summarizeProcessFailure(run) || 'WSL2 环境检查失败',
      inspection: payload && payload.ok === true ? payload : null,
    };
  }
  return { ok: true, distro: distroInfo, error: null, inspection: payload };
}

async function inspectMediaTool(name) {
  const executable = findExecutable(name);
  if (!executable) {
    return {
      available: false,
      version: null,
      fullVersion: null,
      path: null,
      error: `未在 PATH 中找到 ${name}.exe`,
    };
  }
  const run = await spawnCapture(executable, ['-version'], { timeoutMs: 10000, maxBytes: 256 * 1024 });
  const firstLine = stripAnsi(run.stdout || '').split(/\r?\n/).find((line) => line.trim()) || '';
  const version = parseVersion(run.stdout || run.stderr || '');
  const available = run.code === 0 && Boolean(version);
  return {
    available,
    version,
    fullVersion: firstLine.trim() || null,
    path: executable,
    error: available ? null : summarizeProcessFailure(run),
  };
}

async function getFfprobeInfo() {
  return inspectMediaTool('ffprobe');
}

async function getEnvironmentInfo() {
  const [wsl, ffprobe] = await Promise.all([inspectWslRuntime(), getFfprobeInfo()]);
  const inspection = wsl.inspection;
  const rawFfmpeg = inspection && inspection.ffmpeg ? inspection.ffmpeg : null;
  const rawBbdown = inspection && inspection.bbdown ? inspection.bbdown : null;
  const rawCredentials = inspection && inspection.credentials ? inspection.credentials : null;

  const ffmpeg = {
    available: Boolean(rawFfmpeg && rawFfmpeg.available),
    version: rawFfmpeg ? rawFfmpeg.version : null,
    fullVersion: rawFfmpeg ? rawFfmpeg.fullVersion : null,
    path: rawFfmpeg ? rawFfmpeg.path : null,
    error: rawFfmpeg ? rawFfmpeg.error : (wsl.error || 'WSL2 环境检查失败'),
    meetsMinimum: Boolean(rawFfmpeg && rawFfmpeg.available
      && compareVersions(rawFfmpeg.version, MIN_FFMPEG_VERSION) >= 0),
    minimumVersion: MIN_FFMPEG_VERSION,
  };

  const bbInstalled = Boolean(rawBbdown && rawBbdown.installed);
  const bbAvailable = Boolean(rawBbdown && rawBbdown.available);
  const bbdown = {
    installed: bbInstalled,
    available: bbAvailable,
    name: rawBbdown && rawBbdown.name ? rawBbdown.name : 'BBDownNext',
    version: rawBbdown ? rawBbdown.version : null,
    path: rawBbdown ? rawBbdown.path : null,
    error: rawBbdown ? rawBbdown.error : (wsl.error || 'WSL2 环境检查失败'),
    source: rawBbdown ? rawBbdown.source : null,
    isNext: rawBbdown && rawBbdown.isNext !== undefined ? rawBbdown.isNext : null,
  };

  const credentialPath = rawCredentials ? rawCredentials.path : null;
  const credentialDir = rawCredentials ? rawCredentials.dir : null;
  const loggedIn = Boolean(rawCredentials && rawCredentials.exists === true);
  const configExists = isFile(CONFIG_PATH);
  const warnings = [];
  const distro = wsl.distro || { distro: null, version: null, source: 'auto', error: null };

  if (wsl.error) warnings.push(`WSL2 运行时不可用：${wsl.error}`);
  if (distro.distro && distro.version !== null && distro.version !== 2) {
    warnings.push(`WSL 发行版 ${distro.distro} 不是 WSL2（当前 VERSION=${distro.version}）`);
  }
  if (!wsl.error) {
    if (!bbInstalled) warnings.push('未在 WSL2 中找到 BBDownNext');
    else if (!bbAvailable) warnings.push(`WSL2 中的 BBDownNext 当前不可执行：${bbdown.error}`);
    else if (bbdown.isNext === false) warnings.push('当前 WSL2 BBDown 的版本输出未表明它是 BBDownNext，请确认不是已归档的原版');
    if (!ffmpeg.available) warnings.push(`WSL2 ffmpeg 不可用：${ffmpeg.error || '未找到'}`);
    else if (!ffmpeg.meetsMinimum) warnings.push(`WSL2 ffmpeg ${ffmpeg.version} 低于 5.0，不支持杜比视界混流要求`);
  }
  if (!ffprobe.available) warnings.push('Windows ffprobe 不可用');
  if (!configExists) warnings.push('缺少 BBDown.config');
  if (!loggedIn) warnings.push(LOGIN_HINT);

  return {
    runtime: 'wsl2',
    wslDistro: distro.distro,
    wslVersion: distro.version,
    wslFfmpegVersion: ffmpeg.available ? ffmpeg.version : null,
    wslBbdownPath: bbdown.path,
    wslError: wsl.error || null,
    bbdown,
    ffmpeg,
    ffprobe,
    config: { exists: configExists === true, path: CONFIG_PATH },
    credentials: {
      exists: loggedIn,
      path: credentialPath,
      dir: credentialDir,
    },
    loggedIn,
    loginHint: loggedIn ? null : LOGIN_HINT,
    warnings,
    node: { version: process.version, execPath: process.execPath },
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

  let candidate = input;
  if (/^(?:(?:www|m)\.)?bilibili\.com\//i.test(candidate) || /^b23\.tv\//i.test(candidate)) {
    candidate = `https://${candidate}`;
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
  if (host === 'b23.tv') {
    const match = parsed.pathname.match(/^\/([A-Za-z0-9]{4,20})\/?$/);
    if (!match) return invalidInput('b23.tv 短链格式不正确');
    return {
      ok: true,
      kind: 'short-url',
      bvid: null,
      normalized: `https://b23.tv/${match[1]}`,
    };
  }

  if (!['www.bilibili.com', 'bilibili.com', 'm.bilibili.com'].includes(host)) {
    return invalidInput('仅支持 bilibili.com 的视频链接或 b23.tv 短链');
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
    normalized: `https://www.bilibili.com/video/${bvid}`,
  };
}

function normalizeJobOptions(request) {
  const source = request && typeof request === 'object' ? request : {};
  return {
    allPages: source.allPages === true,
    danmaku: source.danmaku === true,
    subtitle: source.subtitle === true,
  };
}

function buildBbdArgs(validated, options, paths) {
  const target = typeof paths === 'string'
    ? { configPath: CONFIG_PATH, workDir: DOWNLOADS_DIR, ffmpegPath: paths }
    : (paths || {});
  const configPath = target.configPath || CONFIG_PATH;
  const workDir = target.workDir || DOWNLOADS_DIR;
  const ffmpegPath = target.ffmpegPath;
  if (!ffmpegPath) throw new Error('buildBbdArgs 需要 ffmpegPath');

  // --get av and --mux mpeg4 live only in BBDown.config (single source of truth).
  const args = [
    validated.normalized,
    '--config', configPath,
    '--work-dir', workDir,
    '--ffmpeg-path', ffmpegPath,
    '--pages', options.allPages ? 'all' : '1',
  ];
  if (options.danmaku) args.push('--with', 'd');
  if (options.subtitle) args.push('--with', 'sS');
  return args;
}

// Recursively scans the whole downloads tree, including downloads/videos/ and
// the danmaku/subtitles side directories. Legacy .mp4 files placed directly in
// downloads/ are still detected; only regular .mp4 files enter the snapshot.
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
        // The file disappeared while walking; simply omit it.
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
    // Reported below as an ffprobe failure / missing file.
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
  return /尚未登录|未登录|请先登录|请登录|需要登录|清晰度受限|清晰度[^。\n]{0,15}(?:不足|受限)|仅提供试看片段|仅返回试看片段|需要大会员|大会员专享限制|not\s+logged\s+in|login\s+required|premium\s+required/i.test(String(text || ''));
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

  const root = path.resolve(DOWNLOADS_DIR);
  const candidate = path.resolve(root, inputPath);
  const relative = path.relative(root, candidate);
  const inside = relative !== '' && relative !== '..'
    && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  const isRoot = candidate.toLowerCase() === root.toLowerCase();

  if (!inside && !(allowRoot && isRoot)) {
    const error = new Error('目标必须位于 downloads/ 目录内');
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
    const realRoot = await fsp.realpath(root);
    const realCandidate = stat ? await fsp.realpath(candidate) : candidate;
    const realRelative = path.relative(realRoot, realCandidate);
    const realInside = realRelative !== '' && realRelative !== '..'
      && !realRelative.startsWith(`..${path.sep}`) && !path.isAbsolute(realRelative);
    const realIsRoot = realCandidate.toLowerCase() === realRoot.toLowerCase();
    if (!realInside && !(allowRoot && realIsRoot)) {
      const error = new Error('目标的真实路径位于 downloads/ 目录外');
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

  return { path: candidate, stat, isRoot, root };
}

function runDownloadTask(request, hooks = {}) {
  let settled = false;
  let cancelRequested = false;
  let child = null;
  let childPid = null;
  let childClosed = false;
  let spawnError = null;
  let logText = '';
  let distro = null;
  let canCleanup = false;
  let cleanupCalled = false;
  let cleanupResult = null;
  let cancelPromise = null;
  let forceKillTimer = null;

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
    pid: childPid,
    startedAt,
    finishedAt: null,
    files: [],
    ...fields,
  });

  const canceledBeforeSpawn = () => makeResult({
    status: 'canceled',
    message: '任务已取消',
    finishedAt: nowIso(),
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
      // Logging hooks must never break a download.
    }
  };

  async function cleanupOnce() {
    if (cleanupCalled) return cleanupResult || { ok: true, errors: [] };
    if (!canCleanup || !distro) return { ok: true, errors: [], skipped: true };
    cleanupCalled = true;
    try {
      const run = await runWslBridge(distro, ['cleanup', jobId], {
        timeoutMs: 20000,
        maxBytes: 256 * 1024,
      });
      const payload = parseBridgePayload(run);
      if (run.code === 0 && payload && payload.ok === true) {
        cleanupResult = { ok: true, errors: Array.isArray(payload.errors) ? payload.errors : [] };
      } else {
        const errors = Array.isArray(payload && payload.errors) && payload.errors.length > 0
          ? payload.errors
          : [(payload && payload.error) || summarizeProcessFailure(run) || 'WSL2 临时目录清理失败'];
        cleanupResult = { ok: false, errors };
      }
    } catch (error) {
      cleanupResult = { ok: false, errors: [cleanOneLine(error && error.message ? error.message : String(error))] };
    }
    return cleanupResult;
  }

  function startWslCancel() {
    if (cancelPromise || !distro) return;
    const targetDistro = distro;
    cancelPromise = (async () => {
      try {
        const run = await runWslBridge(targetDistro, ['cancel', jobId], {
          timeoutMs: 20000,
          maxBytes: 256 * 1024,
        });
        const payload = parseBridgePayload(run);
        if (run.code === 0 && payload && payload.ok === true) {
          emitLog('stdout', '[local-bili-dl] 已终止 WSL2 任务进程组并确认退出');
          return payload;
        }
        const detail = (payload && payload.error) || summarizeProcessFailure(run) || '取消确认失败';
        emitLog('stderr', `[local-bili-dl] WSL2 取消确认失败：${detail}`);
        return { ok: false, error: detail };
      } catch (error) {
        const detail = cleanOneLine(error && error.message ? error.message : String(error));
        emitLog('stderr', `[local-bili-dl] WSL2 取消执行异常：${detail}`);
        return { ok: false, error: detail };
      }
    })();

    cancelPromise.then(() => {
      if (settled || childClosed || !child || !childPid) return;
      forceKillTimer = setTimeout(() => {
        if (settled || childClosed) return;
        emitLog('stderr', '[local-bili-dl] WSL 会话未在取消后退出，强制结束 Windows 侧 wsl.exe');
        killProcessTree(childPid);
      }, 3000);
      forceKillTimer.unref?.();
    });
  }

  const promise = (async () => {
    try {
      if (!validation.ok) {
        return makeResult({
          error: validation.message,
          message: validation.message,
          finishedAt: nowIso(),
        });
      }
      if (cancelRequested) return canceledBeforeSpawn();
      if (!isFile(CONFIG_PATH)) {
        const message = `缺少配置文件：${CONFIG_PATH}`;
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }

      const [wslRuntime, ffprobeInfo] = await Promise.all([inspectWslRuntime(), getFfprobeInfo()]);
      if (cancelRequested) return canceledBeforeSpawn();
      if (!wslRuntime.ok) {
        const message = `WSL2 运行时不可用：${wslRuntime.error}`;
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }
      const inspection = wslRuntime.inspection;
      distro = wslRuntime.distro.distro;
      if (distro && wslRuntime.distro.version !== null && wslRuntime.distro.version !== 2) {
        const message = `WSL 发行版 ${distro} 当前 VERSION=${wslRuntime.distro.version}，本项目只支持 WSL2`;
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }

      const wslFfmpeg = inspection.ffmpeg || {};
      if (!wslFfmpeg.available) {
        const message = `WSL2 ffmpeg 不可用：${wslFfmpeg.error || '未找到'}`;
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }
      if (compareVersions(wslFfmpeg.version, MIN_FFMPEG_VERSION) < 0) {
        const message = `WSL2 ffmpeg ${wslFfmpeg.version} 低于 5.0，不满足杜比视界混流要求`;
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }
      const wslBbdown = inspection.bbdown || {};
      if (!wslBbdown.available) {
        const message = `WSL2 BBDownNext 不可用：${wslBbdown.error || '未找到可执行文件或版本输出异常'}`;
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }
      if (!ffprobeInfo.available) {
        const message = `Windows ffprobe 不可用：${ffprobeInfo.error || '未找到'}`;
        return makeResult({ error: message, message, finishedAt: nowIso() });
      }

      await fsp.mkdir(DOWNLOADS_DIR, { recursive: true });
      const before = await snapshotMp4(DOWNLOADS_DIR);
      if (cancelRequested) return canceledBeforeSpawn();

      const projectWsl = toWslPath(PROJECT_ROOT);
      const configWsl = `${projectWsl.replace(/\/+$/, '')}/BBDown.config`;
      const downloadsWsl = toWslPath(DOWNLOADS_DIR);
      const jobsRoot = String(inspection.paths && inspection.paths.jobsRoot
        ? inspection.paths.jobsRoot : `${inspection.home}/.cache/local-bili-dl/jobs`).replace(/\/+$/, '');
      const workDirWsl = `${jobsRoot}/${jobId}`;
      const args = buildBbdArgs(validation, options, {
        configPath: configWsl,
        workDir: workDirWsl,
        ffmpegPath: wslFfmpeg.path,
      });

      canCleanup = true;
      let exitInfo = { code: null, signal: null };

      try {
        const wslArgs = buildWslArgs(distro, ['run', jobId, wslBbdown.path, '--', ...args]);
        child = spawn('wsl.exe', wslArgs, {
          cwd: PROJECT_ROOT,
          env: { ...process.env, WSL_UTF8: '1' },
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        childPid = Number.isInteger(child.pid) ? child.pid : null;
        try {
          if (typeof hooks.onSpawn === 'function') hooks.onSpawn({ pid: childPid });
        } catch (_) {
          // Hooks must not break the task.
        }
        if (cancelRequested) startWslCancel();

        const stdoutDecoder = decodeLineStream((line) => emitLog('stdout', line));
        const stderrDecoder = decodeLineStream((line) => emitLog('stderr', line));
        child.stdout.on('data', (chunk) => stdoutDecoder.push(chunk));
        child.stderr.on('data', (chunk) => stderrDecoder.push(chunk));

        exitInfo = await new Promise((resolve) => {
          let done = false;
          const finish = (value) => {
            if (done) return;
            done = true;
            resolve(value);
          };
          child.once('error', (error) => {
            spawnError = error;
            childClosed = true;
            finish({ code: null, signal: null });
          });
          child.once('close', (code, signal) => {
            childClosed = true;
            finish({ code, signal });
          });
        });
        stdoutDecoder.flush();
        stderrDecoder.flush();
      } catch (error) {
        spawnError = error;
      }

      if (cancelRequested && cancelPromise) {
        await cancelPromise;
      }

      let harvestPayload = null;
      let harvestError = null;
      let beforeMove = null;
      if (!cancelRequested) {
        try { beforeMove = await snapshotMp4(DOWNLOADS_DIR); } catch (_) { beforeMove = null; }
        const harvestArgs = ['harvest', jobId, downloadsWsl];
        if (options.danmaku) harvestArgs.push('--danmaku');
        if (options.subtitle) harvestArgs.push('--subtitle');
        try {
          const run = await runWslBridge(distro, harvestArgs, {
            timeoutMs: 120000,
            maxBytes: 8 * 1024 * 1024,
          });
          harvestPayload = parseBridgePayload(run);
          if (run.code !== 0 || !harvestPayload) {
            harvestError = summarizeProcessFailure(run) || 'WSL2 回迁结果不是有效 JSON';
          } else if (harvestPayload.ok === false) {
            const errors = Array.isArray(harvestPayload.errors) ? harvestPayload.errors : [];
            const detail = errors.slice(0, 3).map((item) => `${item.source || '?'}: ${item.error || 'copy failed'}`).join('；');
            harvestError = detail || '回迁过程中有文件复制失败';
          }
        } catch (error) {
          harvestError = cleanOneLine(error && error.message ? error.message : String(error));
        }
        if (harvestPayload && Array.isArray(harvestPayload.copied) && harvestPayload.copied.length > 0) {
          const mp4Count = harvestPayload.copied.filter((item) => /\.mp4$/i.test(item.destination || '')).length;
          const categoryCounts = { videos: 0, danmaku: 0, subtitles: 0 };
          for (const item of harvestPayload.copied) {
            if (item && Object.prototype.hasOwnProperty.call(categoryCounts, item.category)) {
              categoryCounts[item.category] += 1;
            }
          }
          emitLog('stdout', `[local-bili-dl] 已从 WSL2 临时目录安全回迁 ${harvestPayload.copied.length} 个产物（videos ${categoryCounts.videos}、danmaku ${categoryCounts.danmaku}、subtitles ${categoryCounts.subtitles}；mp4 ${mp4Count} 个）`);
        }
        if (harvestError) emitLog('stderr', `[local-bili-dl] 回迁异常：${harvestError}`);
      }

      cleanupResult = await cleanupOnce();
      const cleanupErrors = cleanupResult && cleanupResult.ok === false ? cleanupResult.errors || [] : [];
      if (cleanupErrors.length > 0) emitLog('stderr', `[local-bili-dl] WSL2 清理异常：${cleanupErrors.join('；')}`);

      let after = new Map();
      let snapshotError = null;
      try {
        after = await snapshotMp4(DOWNLOADS_DIR);
      } catch (error) {
        snapshotError = error;
      }

      const baseline = beforeMove || before;
      const newMp4 = diffSnapshots(baseline, after);
      const files = [];
      for (const file of newMp4) {
        files.push(await probeFile(file.path, ffprobeInfo.path));
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }

      const wasCanceled = cancelRequested;
      const needsLogin = !wasCanceled && looksLikeLoginRequired(logText);
      const cleanupFailure = cleanupErrors.length > 0;
      let status;
      let error = null;
      let message = null;

      if (needsLogin) {
        status = 'failed';
        error = LOGIN_HINT;
        message = LOGIN_HINT;
      } else if (spawnError) {
        status = 'failed';
        error = `无法启动 WSL2 任务：${cleanOneLine(spawnError.message || String(spawnError))}`;
        message = error;
      } else if (wasCanceled) {
        status = 'canceled';
        message = '任务已取消';
        if (cleanupFailure) error = `WSL2 临时目录清理失败：${cleanupErrors.join('；')}`;
      } else if (exitInfo.code !== 0) {
        status = 'failed';
        const lastLine = logText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
          .filter((line) => !/^BBDown Next v/i.test(line)).pop();
        const exitLabel = exitInfo.code === null ? '未知' : String(exitInfo.code);
        error = `BBDown 退出码 ${exitLabel}${exitInfo.signal ? `（信号 ${exitInfo.signal}）` : ''}${lastLine ? `：${cleanOneLine(lastLine, 400)}` : ''}`;
        message = error;
      } else if (harvestError) {
        status = 'failed';
        error = `从 WSL2 临时目录回迁文件失败：${cleanOneLine(harvestError, 500)}`;
        message = error;
      } else if (cleanupFailure) {
        status = 'failed';
        error = `WSL2 临时目录清理失败：${cleanOneLine(cleanupErrors.join('；'), 500)}`;
        message = error;
      } else if (snapshotError) {
        status = 'failed';
        error = `无法扫描下载目录：${cleanOneLine(snapshotError.message)}`;
        message = error;
      } else if (files.length === 0) {
        status = 'failed';
        error = 'BBDown 已结束，但 downloads/ 中未发现新生成或变化的 .mp4 文件';
        message = error;
      } else {
        const bad = files.filter((file) => !file.ok);
        if (bad.length) {
          const reasons = [...new Set(bad.flatMap((file) => file.warnings))].join('；');
          status = 'failed';
          error = `有 ${bad.length} 个新 mp4 未通过验片${reasons ? `：${reasons}` : ''}`;
          message = error;
        } else {
          status = 'succeeded';
          message = `下载完成，共 ${files.length} 个文件通过验片`;
        }
      }

      return makeResult({
        ok: status === 'succeeded',
        status,
        message,
        error,
        needsLogin,
        loginHint: needsLogin ? LOGIN_HINT : null,
        exitCode: exitInfo.code,
        signal: exitInfo.signal || null,
        pid: childPid,
        finishedAt: nowIso(),
        files,
      });
    } catch (error) {
      const message = cleanOneLine(error && error.message ? error.message : String(error));
      return makeResult({
        error: message,
        message,
        files: [],
        finishedAt: nowIso(),
      });
    } finally {
      settled = true;
      if (forceKillTimer) {
        clearTimeout(forceKillTimer);
        forceKillTimer = null;
      }
      if (canCleanup && !cleanupCalled) {
        try { await cleanupOnce(); } catch (_) { /* best effort */ }
      }
    }
  })();

  function cancel() {
    if (settled) return false;
    if (cancelRequested) return true;
    cancelRequested = true;
    if (child && childPid && !childClosed) startWslCancel();
    return true;
  }

  return {
    promise,
    cancel,
    isSettled: () => settled,
    wasCanceled: () => cancelRequested,
    get pid() {
      return childPid;
    },
  };
}

module.exports = {
  PROJECT_ROOT,
  DOWNLOADS_DIR,
  LOGS_DIR,
  CONFIG_PATH,
  PUBLIC_DIR,
  WSL_BRIDGE_PATH,
  SERVICE_NAME,
  HOST,
  PORT,
  LOGIN_HINT,
  MIN_FFMPEG_VERSION,
  getEnvironmentInfo,
  ARCHIVE_CATEGORIES,
  validateInput,
  normalizeJobOptions,
  buildBbdArgs,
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
  toWslPath,
  detectWslDistro,
  inspectWslRuntime,
  getFfprobeInfo,
  buildWslArgs,
};
