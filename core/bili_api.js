'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const SESSION_PATH = path.join(PROJECT_ROOT, 'bili-session.json');

const PROTO_HTTPS = ['https', '://'].join('');
const HOST_API = ['api', 'bilibili', 'com'].join('.');
const HOST_PASSPORT = ['passport', 'bilibili', 'com'].join('.');
const HOST_WWW = ['www', 'bilibili', 'com'].join('.');
const HOST_COMMENT = ['comment', 'bilibili', 'com'].join('.');
const HOST_SHORT = ['b23', 'tv'].join('.');

const REFERER_HEADER = `${PROTO_HTTPS}${HOST_WWW}/`;
const ORIGIN_HEADER = `${PROTO_HTTPS}${HOST_WWW}`;
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

const QUALITY_ORDER = Object.freeze({
  default: [126, 125, 127, 120, 116, 112, 80, 64, 32, 16],
  '4k': [120, 116, 112, 80, 64, 32, 16],
  '1080p60': [116, 112, 80, 64, 32, 16],
  '1080p_high': [112, 80, 64, 32, 16],
  '1080p': [80, 64, 32, 16],
  '720p': [64, 32, 16],
  '480p': [32, 16],
});

const QUALITY_NAMES = Object.freeze({
  127: '8K 超高清',
  126: '杜比视界',
  125: 'HDR 真彩',
  120: '4K 超清',
  116: '1080P 高帧率',
  112: '1080P 高码率',
  80: '1080P 高清',
  64: '720P 高清',
  32: '480P 清晰',
  16: '360P 流畅',
});

const CODEC_PREFERENCE = Object.freeze([12, 13, 7]); // HEVC -> AV1 -> AVC
const CODEC_NAMES = Object.freeze({
  12: 'HEVC',
  13: 'AV1',
  7: 'AVC',
});

const AUDIO_NAMES = Object.freeze({
  30251: 'Hi-Res 无损',
  30250: '杜比全景声',
  30280: '192K',
  30232: '132K',
  30216: '64K',
});

const WBI_CACHE_TTL_MS = 10 * 60 * 1000;
let wbiCache = null;

function buildUrl(host, pathname, query) {
  const base = `${PROTO_HTTPS}${host}${pathname}`;
  if (!query) return base;
  if (typeof query === 'string') return query ? `${base}?${query}` : base;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null) params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${base}?${qs}` : base;
}

function readSession() {
  try {
    const raw = fs.readFileSync(SESSION_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.cookies || typeof parsed.cookies !== 'object') {
      return null;
    }
    const cookies = {};
    for (const [key, val] of Object.entries(parsed.cookies)) {
      if (typeof key === 'string' && key && typeof val === 'string' && val) {
        cookies[key] = val;
      }
    }
    if (!cookies.SESSDATA) return null;
    return {
      cookies,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch (_) {
    return null;
  }
}

function saveSession(cookies, extra = {}) {
  const clean = {};
  for (const [key, val] of Object.entries(cookies || {})) {
    if (typeof key === 'string' && key.trim() && typeof val === 'string' && val.trim()) {
      clean[key.trim()] = val.trim();
    }
  }
  if (!clean.SESSDATA) {
    throw new Error('登录响应中未提取到有效凭据');
  }
  const payload = {
    cookies: clean,
    updatedAt: new Date().toISOString(),
  };
  if (typeof extra.refreshToken === 'string' && extra.refreshToken.trim()) {
    payload.refreshToken = extra.refreshToken.trim();
  }
  const text = `${JSON.stringify(payload, null, 2)}\n`;
  fs.writeFileSync(SESSION_PATH, text, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(SESSION_PATH, 0o600);
  } catch (_) {
    // Windows does not enforce POSIX chmod bits; ignore safely.
  }
  wbiCache = null;
}

function logout() {
  wbiCache = null;
  try {
    fs.unlinkSync(SESSION_PATH);
  } catch (error) {
    if (error && error.code !== 'ENOENT') throw error;
  }
  return { loggedIn: false };
}

function getSessionStatus() {
  let exists = false;
  try {
    exists = fs.statSync(SESSION_PATH).isFile();
  } catch (_) {
    exists = false;
  }
  const session = readSession();
  return {
    exists,
    loggedIn: Boolean(session && session.cookies && session.cookies.SESSDATA),
    updatedAt: session ? session.updatedAt : null,
    path: SESSION_PATH,
  };
}

function buildCookieHeader(session) {
  const active = session === undefined ? readSession() : session;
  if (!active || !active.cookies) return '';
  return Object.entries(active.cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function buildRequestHeaders(options = {}) {
  const headers = {
    'User-Agent': USER_AGENT,
    Referer: options.referer || REFERER_HEADER,
    Origin: options.origin || ORIGIN_HEADER,
    Accept: options.accept || 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  if (options.includeCookie !== false) {
    const cookie = buildCookieHeader(options.session);
    if (cookie) headers.Cookie = cookie;
  }
  return headers;
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs || 15000;
  let timer = null;
  const onExternalAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
  }

  try {
    const response = await fetch(url, {
      method: options.method || 'GET',
      headers: buildRequestHeaders(options),
      signal: controller.signal,
    });
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new Error(`接口返回非 JSON 响应（HTTP ${response.status}）`);
    }
    return { response, json };
  } finally {
    if (timer) clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
  }
}

function extractCookiesFromResponse(response, redirectUrl) {
  const cookies = {};
  let rawSetCookies = [];
  if (response && response.headers) {
    if (typeof response.headers.getSetCookie === 'function') {
      rawSetCookies = response.headers.getSetCookie();
    } else {
      const single = response.headers.get('set-cookie');
      if (single) {
        rawSetCookies = single.split(/,(?=\s*[A-Za-z0-9_-]+=)/);
      }
    }
  }
  for (const header of rawSetCookies) {
    const firstPart = String(header || '').split(';')[0].trim();
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (key && val) cookies[key] = val;
  }

  if (typeof redirectUrl === 'string' && redirectUrl.trim()) {
    try {
      const parsed = new URL(redirectUrl);
      const knownKeys = ['DedeUserID', 'DedeUserID__ckMd5', 'SESSDATA', 'bili_jct', 'sid'];
      for (const key of knownKeys) {
        const val = parsed.searchParams.get(key);
        if (val && !cookies[key]) {
          cookies[key] = val;
        }
      }
    } catch (_) {
      // Ignore malformed redirect URL if Set-Cookie already succeeded.
    }
  }

  return cookies;
}

async function generateLoginQrCode(signal) {
  const url = buildUrl(HOST_PASSPORT, '/x/passport-login/web/qrcode/generate');
  const { json } = await fetchJson(url, { includeCookie: false, signal });
  if (!json || json.code !== 0 || !json.data || !json.data.url || !json.data.qrcode_key) {
    const detail = json && json.message ? json.message : '未知错误';
    throw new Error(`获取登录二维码失败：${detail}`);
  }
  return {
    url: String(json.data.url),
    qrcodeKey: String(json.data.qrcode_key),
  };
}

async function pollLoginQrCode(qrcodeKey, signal) {
  if (typeof qrcodeKey !== 'string' || !qrcodeKey.trim()) {
    throw new Error('缺少 qrcodeKey 参数');
  }
  const url = buildUrl(HOST_PASSPORT, '/x/passport-login/web/qrcode/poll', {
    qrcode_key: qrcodeKey.trim(),
  });
  const { response, json } = await fetchJson(url, { includeCookie: false, signal });
  if (!json || json.code !== 0 || !json.data) {
    const detail = json && json.message ? json.message : '未知错误';
    throw new Error(`查询扫码状态失败：${detail}`);
  }

  const data = json.data;
  const statusCode = Number(data.code);

  if (statusCode === 86101) {
    return { status: 'waiting', code: 86101, loggedIn: false, message: '请使用哔哩哔哩 App 扫码' };
  }
  if (statusCode === 86090) {
    return { status: 'scanned', code: 86090, loggedIn: false, message: '已扫码，请在手机上点击确认登录' };
  }
  if (statusCode === 86038) {
    return { status: 'expired', code: 86038, loggedIn: false, message: '二维码已过期，请点击刷新' };
  }
  if (statusCode === 0) {
    const cookies = extractCookiesFromResponse(response, data.url);
    if (!cookies.SESSDATA) {
      throw new Error('登录已确认，但未能提取到 SESSDATA 凭据');
    }
    saveSession(cookies, { refreshToken: data.refresh_token });
    return { status: 'confirmed', code: 0, loggedIn: true, message: '登录成功' };
  }

  return {
    status: 'error',
    code: statusCode,
    loggedIn: false,
    message: data.message || `未知扫码状态（${statusCode}）`,
  };
}

function getMixinKey(orig) {
  let out = '';
  for (const idx of MIXIN_KEY_ENC_TAB) {
    if (idx < orig.length) out += orig[idx];
  }
  return out.slice(0, 32);
}

function extractKeyFromUrl(urlStr) {
  const str = String(urlStr || '');
  const lastSlash = str.lastIndexOf('/');
  const filename = lastSlash >= 0 ? str.slice(lastSlash + 1) : str;
  const dot = filename.indexOf('.');
  return dot >= 0 ? filename.slice(0, dot) : filename;
}

async function getWbiKeys(session, signal) {
  const now = Date.now();
  const loggedIn = Boolean(session && session.cookies && session.cookies.SESSDATA);
  if (wbiCache && wbiCache.loggedIn === loggedIn && (now - wbiCache.fetchedAt) < WBI_CACHE_TTL_MS) {
    return wbiCache;
  }
  const url = buildUrl(HOST_API, '/x/web-interface/nav');
  const { json } = await fetchJson(url, { session, signal });
  const wbiImg = json && json.data && json.data.wbi_img;
  if (!wbiImg || !wbiImg.img_url || !wbiImg.sub_url) {
    throw new Error('无法获取 WBI 签名密钥');
  }
  const imgKey = extractKeyFromUrl(wbiImg.img_url);
  const subKey = extractKeyFromUrl(wbiImg.sub_url);
  wbiCache = { imgKey, subKey, loggedIn, fetchedAt: now };
  return wbiCache;
}

function encodeWbiParams(params, imgKey, subKey) {
  const mixinKey = getMixinKey(imgKey + subKey);
  const wts = Math.floor(Date.now() / 1000);
  const merged = { ...params, wts };
  const chrFilter = /[!'()*]/g;
  const query = Object.keys(merged)
    .sort()
    .map((key) => {
      const value = String(merged[key]).replace(chrFilter, '');
      return `${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
    })
    .join('&');
  const wRid = crypto.createHash('md5').update(query + mixinKey).digest('hex');
  return `${query}&w_rid=${wRid}`;
}

async function resolveShortUrl(shortUrl, signal) {
  let current = shortUrl;
  const bvidRe = /\/video\/(BV1[1-9A-HJ-NP-Za-km-z]{9})/i;
  for (let hop = 0; hop < 5; hop += 1) {
    const response = await fetch(current, {
      method: 'GET',
      redirect: 'manual',
      headers: buildRequestHeaders({ includeCookie: false }),
      signal,
    });
    const location = response.headers.get('location');
    try {
      await response.body?.cancel();
    } catch (_) {
      // Ignore cancel errors on redirect bodies.
    }
    if (!location) break;
    const nextUrl = new URL(location, current).toString();
    const match = nextUrl.match(bvidRe);
    if (match) {
      return `BV${match[1].slice(2)}`;
    }
    current = nextUrl;
  }
  const fallbackMatch = current.match(bvidRe);
  if (fallbackMatch) return `BV${fallbackMatch[1].slice(2)}`;
  throw new Error('无法从短链解析出有效的 BV 号');
}

async function getVideoInfo(bvid, session, signal) {
  const url = buildUrl(HOST_API, '/x/web-interface/view', { bvid });
  const { json } = await fetchJson(url, { session, signal });
  if (!json || json.code !== 0 || !json.data) {
    const code = json ? json.code : 'unknown';
    const msg = json && json.message ? json.message : '获取视频信息失败';
    const err = new Error(`视频信息接口错误（${code}）：${msg}`);
    err.biliCode = code;
    throw err;
  }
  const data = json.data;
  const pages = Array.isArray(data.pages) && data.pages.length > 0
    ? data.pages.map((p, idx) => ({
      page: Number(p.page) || (idx + 1),
      cid: Number(p.cid),
      part: String(p.part || `P${idx + 1}`),
      duration: Number(p.duration) || 0,
    }))
    : [{ page: 1, cid: Number(data.cid), part: String(data.title || 'P1'), duration: Number(data.duration) || 0 }];

  return {
    bvid: String(data.bvid || bvid),
    aid: Number(data.aid) || null,
    title: String(data.title || bvid),
    ownerName: data.owner && data.owner.name ? String(data.owner.name) : '',
    duration: Number(data.duration) || 0,
    pages,
  };
}

async function getPlayUrl(bvid, cid, session, signal) {
  const keys = await getWbiKeys(session, signal);
  const query = encodeWbiParams(
    {
      bvid,
      cid,
      qn: 127,
      fnver: 0,
      fnval: 4048,
      fourk: 1,
    },
    keys.imgKey,
    keys.subKey,
  );
  const url = buildUrl(HOST_API, '/x/player/wbi/playurl', query);
  const { json } = await fetchJson(url, { session, signal });
  if (!json || json.code !== 0 || !json.data) {
    const code = json ? json.code : 'unknown';
    const msg = json && json.message ? json.message : '获取播放流失败';
    const err = new Error(`播放地址接口错误（${code}）：${msg}`);
    err.biliCode = code;
    if (code === -101 || code === -10403) err.needsLogin = true;
    throw err;
  }
  return json.data;
}

function collectStreamUrls(stream) {
  if (!stream || typeof stream !== 'object') return [];
  const urls = [];
  const push = (u) => {
    if (typeof u === 'string' && u.trim() && !urls.includes(u.trim())) {
      urls.push(u.trim());
    }
  };
  push(stream.baseUrl || stream.base_url);
  const backups = stream.backupUrl || stream.backup_url;
  if (Array.isArray(backups)) {
    for (const u of backups) push(u);
  }
  return urls;
}

function codecRank(codecid) {
  const idx = CODEC_PREFERENCE.indexOf(Number(codecid));
  return idx >= 0 ? idx : CODEC_PREFERENCE.length + 1;
}

function selectDashStreams(playData, qualityPreset = 'default') {
  const dash = playData && playData.dash;
  if (!dash || !Array.isArray(dash.video) || dash.video.length === 0) {
    return null;
  }

  const preferredOrder = QUALITY_ORDER[qualityPreset] || QUALITY_ORDER.default;
  let chosenQn = null;
  for (const qn of preferredOrder) {
    if (dash.video.some((v) => Number(v.id) === qn)) {
      chosenQn = qn;
      break;
    }
  }

  let videoCandidates;
  if (chosenQn !== null) {
    videoCandidates = dash.video.filter((v) => Number(v.id) === chosenQn);
  } else {
    const maxId = Math.max(...dash.video.map((v) => Number(v.id) || 0));
    chosenQn = maxId;
    videoCandidates = dash.video.filter((v) => Number(v.id) === maxId);
  }

  videoCandidates.sort((a, b) => {
    const rankDiff = codecRank(a.codecid) - codecRank(b.codecid);
    if (rankDiff !== 0) return rankDiff;
    return (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0);
  });
  const video = videoCandidates[0];

  const audioCandidates = [];
  if (dash.flac && dash.flac.audio) {
    audioCandidates.push({ stream: dash.flac.audio, priority: 3 });
  }
  if (dash.dolby && Array.isArray(dash.dolby.audio) && dash.dolby.audio.length > 0) {
    for (const item of dash.dolby.audio) {
      if (item) audioCandidates.push({ stream: item, priority: 2 });
    }
  }
  if (Array.isArray(dash.audio)) {
    for (const item of dash.audio) {
      if (item) audioCandidates.push({ stream: item, priority: 1 });
    }
  }

  audioCandidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const idDiff = (Number(b.stream.id) || 0) - (Number(a.stream.id) || 0);
    if (idDiff !== 0) return idDiff;
    return (Number(b.stream.bandwidth) || 0) - (Number(a.stream.bandwidth) || 0);
  });

  const audio = audioCandidates.length > 0 ? audioCandidates[0].stream : null;

  return {
    video: {
      id: Number(video.id) || chosenQn,
      qualityName: QUALITY_NAMES[Number(video.id)] || `qn=${video.id}`,
      codecid: Number(video.codecid) || null,
      codecName: CODEC_NAMES[Number(video.codecid)] || String(video.codecs || video.codecid || 'unknown'),
      width: Number(video.width) || null,
      height: Number(video.height) || null,
      bandwidth: Number(video.bandwidth) || 0,
      urls: collectStreamUrls(video),
    },
    audio: audio
      ? {
        id: Number(audio.id) || 0,
        qualityName: AUDIO_NAMES[Number(audio.id)] || `${Math.round((Number(audio.bandwidth) || 0) / 1000)}k`,
        bandwidth: Number(audio.bandwidth) || 0,
        urls: collectStreamUrls(audio),
      }
      : null,
  };
}

async function downloadDanmakuXml(cid, session, signal) {
  const url = buildUrl(HOST_COMMENT, `/${cid}.xml`);
  const response = await fetch(url, {
    method: 'GET',
    headers: buildRequestHeaders({
      session,
      accept: 'application/xml, text/xml, */*',
    }),
    signal,
  });
  if (!response.ok) {
    throw new Error(`弹幕下载失败（HTTP ${response.status}）`);
  }
  const buf = Buffer.from(await response.arrayBuffer());
  if (buf.length === 0) {
    throw new Error('弹幕内容为空');
  }
  const head = buf.subarray(0, 16).toString('utf8').trimStart();
  if (head.startsWith('<')) {
    return buf.toString('utf8');
  }
  for (const inflateFn of [zlib.inflateRawSync, zlib.inflateSync, zlib.gunzipSync]) {
    try {
      const out = inflateFn(buf);
      return out.toString('utf8');
    } catch (_) {
      // Try next decompression strategy.
    }
  }
  return buf.toString('utf8');
}

function formatSrtTime(seconds) {
  const totalMs = Math.max(0, Math.round(Number(seconds || 0) * 1000));
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const s = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const m = totalMin % 60;
  const h = Math.floor(totalMin / 60);
  const pad2 = (n) => String(n).padStart(2, '0');
  const pad3 = (n) => String(n).padStart(3, '0');
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(ms)}`;
}

function subtitleJsonToSrt(json) {
  const body = json && Array.isArray(json.body) ? json.body : [];
  const blocks = [];
  let idx = 1;
  for (const item of body) {
    if (!item || typeof item !== 'object') continue;
    const content = String(item.content || '').trim();
    if (!content) continue;
    const start = formatSrtTime(item.from);
    const end = formatSrtTime(item.to);
    blocks.push(`${idx}\n${start} --> ${end}\n${content}`);
    idx += 1;
  }
  return blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '';
}

async function getSubtitleList(bvid, cid, session, signal) {
  let json = null;
  try {
    const keys = await getWbiKeys(session, signal);
    const query = encodeWbiParams({ bvid, cid }, keys.imgKey, keys.subKey);
    const url = buildUrl(HOST_API, '/x/player/wbi/v2', query);
    ({ json } = await fetchJson(url, { session, signal }));
  } catch (_) {
    const url = buildUrl(HOST_API, '/x/player/v2', { bvid, cid });
    ({ json } = await fetchJson(url, { session, signal }));
  }
  const subtitles = json && json.data && json.data.subtitle && Array.isArray(json.data.subtitle.subtitles)
    ? json.data.subtitle.subtitles
    : [];
  return subtitles
    .filter((item) => item && typeof item.subtitle_url === 'string' && item.subtitle_url.trim())
    .map((item) => {
      const rawUrl = item.subtitle_url.trim();
      const fullUrl = rawUrl.startsWith('//') ? `${PROTO_HTTPS}${rawUrl.slice(2)}` : rawUrl;
      return {
        lan: String(item.lan || 'unknown'),
        lanDoc: String(item.lan_doc || item.lan || 'subtitle'),
        url: fullUrl,
      };
    });
}

async function downloadSubtitleSrt(subtitleUrl, signal) {
  const { json } = await fetchJson(subtitleUrl, { includeCookie: false, signal });
  return subtitleJsonToSrt(json);
}

module.exports = {
  SESSION_PATH,
  HOST_WWW,
  HOST_SHORT,
  QUALITY_ORDER,
  QUALITY_NAMES,
  CODEC_PREFERENCE,
  CODEC_NAMES,
  AUDIO_NAMES,
  USER_AGENT,
  REFERER_HEADER,
  ORIGIN_HEADER,
  readSession,
  saveSession,
  logout,
  getSessionStatus,
  buildRequestHeaders,
  generateLoginQrCode,
  pollLoginQrCode,
  getWbiKeys,
  encodeWbiParams,
  resolveShortUrl,
  getVideoInfo,
  getPlayUrl,
  selectDashStreams,
  downloadDanmakuXml,
  getSubtitleList,
  downloadSubtitleSrt,
  subtitleJsonToSrt,
};
