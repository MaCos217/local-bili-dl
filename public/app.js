(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const TERMINAL_STATES = new Set(['succeeded', 'failed', 'canceled']);
  const STATUS_LABELS = Object.freeze({
    queued: '排队中',
    running: '下载中',
    succeeded: '已完成',
    failed: '失败',
    canceled: '已取消',
  });
  const QUALITY_LABELS = Object.freeze({
    default: '默认最高',
    '4k': '4K 超清',
    '1080p60': '1080P60',
    '1080p_high': '1080P 高码率',
    '1080p': '1080P 高清',
    '720p': '720P 高清',
    '480p': '480P 清晰',
  });
  const BVID_PATTERN = /^BV1[1-9A-HJ-NP-Za-km-z]{9}$/;
  const LOG_CAP = 1500;

  const store = {
    env: null,
    offline: false,
    drawerOpen: false,
    jobs: new Map(),
    order: [],
    selectedId: null,
    streams: new Map(),
    streamState: new Map(), // 'connecting' | 'open' | 'reconnecting' | 'closed'
    lastEventId: new Map(),
    doneIds: new Set(),
    logs: new Map(),
    autoScroll: true,
    refreshingJobs: false,
    toastTimer: null,
    qrModalOpen: false,
    qrKey: null,
    qrPollTimer: null,
    qrPolling: false,
    dirModalOpen: false,
    ffmpegModalOpen: false,
  };

  /* -------------------------------------------------------
     Formatting & Pure Utilities
     ------------------------------------------------------- */
  const str = (val, fallback = '') => (val === null || val === undefined || val === '' ? fallback : String(val));
  const shortId = (id) => String(id || '').slice(0, 8);

  function isNetworkFailure(err) {
    if (!err) return false;
    const msg = String(err.message || err);
    return err.name === 'TypeError' || /Failed to fetch|NetworkError|fetch failed|Load failed/i.test(msg);
  }

  function formatTimestamp(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  }

  function formatClock(date = new Date()) {
    return date.toLocaleTimeString('zh-CN', { hour12: false });
  }

  function formatBytes(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return '未知';
    if (n < 1024) return `${n} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let v = n / 1024;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return `${v.toFixed(v >= 100 ? 0 : 2)} ${units[i]}`;
  }

  function formatDuration(seconds) {
    const n = Number(seconds);
    if (!Number.isFinite(n) || n <= 0) return '未知';
    const total = Math.round(n);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (x) => String(x).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function estimateBitrate(bytes, seconds) {
    const size = Number(bytes);
    const dur = Number(seconds);
    if (!Number.isFinite(size) || !Number.isFinite(dur) || size <= 0 || dur <= 0) return null;
    const kbps = (size * 8) / dur / 1000;
    return kbps >= 1000 ? `≈ ${(kbps / 1000).toFixed(2)} Mbps` : `≈ ${Math.round(kbps)} kbps`;
  }

  function archiveCategory(filePath) {
    const norm = String(filePath || '').replace(/\\/g, '/').toLowerCase();
    if (norm.includes('/videos/')) return 'videos/';
    if (norm.includes('/danmaku/')) return 'danmaku/';
    if (norm.includes('/subtitles/')) return 'subtitles/';
    return null;
  }

  function baseName(filePath) {
    return String(filePath || '').split(/[\\/]/).pop() || '未命名文件';
  }

  function checkInputBasic(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return { ok: false, message: '请输入 B站视频链接或 BV 号' };
    if (trimmed.length > 2048) return { ok: false, message: '输入过长（最多 2048 个字符）' };
    if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
      return { ok: false, message: '输入中不能包含空白或控制字符' };
    }
    if (BVID_PATTERN.test(trimmed) || trimmed.includes('/')) {
      return { ok: true };
    }
    return { ok: false, message: '请输入有效的 BV 号（BV1 开头 12 位）或视频链接' };
  }

  /* -------------------------------------------------------
     API Helpers (Strictly Relative Paths)
     ------------------------------------------------------- */
  async function requestJson(path, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    const response = await fetch(path, { ...options, headers });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || !data.ok) {
      const msg = data && data.error && data.error.message ? data.error.message : `HTTP ${response.status}`;
      const err = new Error(msg);
      err.status = response.status;
      err.code = data && data.error ? data.error.code : null;
      throw err;
    }
    return data;
  }

  /* -------------------------------------------------------
     UI Feedback Helpers
     ------------------------------------------------------- */
  function toast(message, isError = false) {
    const el = $('toast');
    el.textContent = message;
    el.className = `toast is-open${isError ? ' is-error' : ''}`;
    if (store.toastTimer) clearTimeout(store.toastTimer);
    store.toastTimer = setTimeout(() => {
      el.classList.remove('is-open');
    }, 2500);
  }

  function setFormFeedback(message, tone = '') {
    const el = $('form-feedback');
    el.textContent = message || '';
    el.className = 'form-feedback';
    if (tone === 'error') el.classList.add('is-error');
    else if (tone === 'ok') el.classList.add('is-ok');
  }

  function setQueueNotice(message, isError = false) {
    const el = $('queue-notice');
    if (!message) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'queue-notice';
      return;
    }
    el.hidden = false;
    el.textContent = message;
    el.className = `queue-notice${isError ? ' is-error' : ''}`;
  }

  function setOfflineState(offline, reason = '') {
    store.offline = offline;
    const bar = $('offline-alert');
    bar.hidden = !offline;
    if (offline) {
      $('offline-text').textContent = reason
        ? `无法连接本地服务（127.0.0.1:3460）：${reason}。请确认已通过 start.vbs 或 start.bat 启动服务。`
        : '无法连接本地服务（127.0.0.1:3460）。请确认已通过 start.vbs 或 start.bat 启动服务。';
    }
  }

  function makeEl(tag, className, textContent) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (textContent !== undefined) node.textContent = textContent;
    return node;
  }

  function makeActionButton(label, className, action, dataset, disabled = false) {
    const btn = makeEl('button', className, label);
    btn.type = 'button';
    btn.dataset.action = action;
    if (dataset) Object.assign(btn.dataset, dataset);
    btn.disabled = disabled;
    return btn;
  }

  /* -------------------------------------------------------
     Environment Telemetry & Drawer Rendering
     ------------------------------------------------------- */
  function makeTelemetryItem(key, val, dotClass) {
    const item = makeEl('span', 'telemetry-item');
    const dot = makeEl('span', `dot ${dotClass}`);
    dot.setAttribute('aria-hidden', 'true');
    item.append(dot, makeEl('span', 'telemetry-key', key), makeEl('span', 'telemetry-val', val));
    return item;
  }

  function addEnvRow(dl, label, value, mono = true) {
    const wrap = makeEl('div', 'env-row');
    const dt = makeEl('dt', '', label);
    const dd = makeEl('dd', mono ? 'mono' : '', value);
    wrap.append(dt, dd);
    dl.append(wrap);
  }

  function syncAuthButton(loggedIn) {
    const btn = $('auth-btn');
    const label = $('auth-btn-label');
    if (!btn || !label) return;
    if (loggedIn === true) {
      btn.classList.add('is-logged-in');
      label.textContent = '已登录（切换/退出）';
    } else {
      btn.classList.remove('is-logged-in');
      label.textContent = '扫码登录';
    }
  }

  function renderEnvironment(env, isOffline = false) {
    store.env = env || null;
    const bar = $('telemetry-bar');
    const dl = $('env-grid');
    bar.replaceChildren();
    dl.replaceChildren();

    const loginAlert = $('login-alert');
    const envAlert = $('env-alert');

    if (isOffline) {
      syncAuthButton(false);
      bar.append(
        makeTelemetryItem('服务', '离线', 'err'),
        makeTelemetryItem('Node.js', '—', 'cancel'),
        makeTelemetryItem('FFmpeg', '—', 'cancel'),
        makeTelemetryItem('ffprobe', '—', 'cancel'),
        makeTelemetryItem('登录状态', '—', 'cancel'),
      );
      addEnvRow(dl, '连接状态', '本地服务离线，无法访问 /api/env', false);
      loginAlert.hidden = true;
      envAlert.hidden = true;
      return;
    }

    if (!env) {
      syncAuthButton(false);
      bar.append(makeTelemetryItem('环境状态', '读取失败', 'err'));
      addEnvRow(dl, '状态', '读取失败', false);
      loginAlert.hidden = true;
      return;
    }

    const node = env.node || {};
    const ff = env.ffmpeg || {};
    const fp = env.ffprobe || {};
    const session = env.session || {};

    const nodeDot = node.meetsMinimum !== false ? 'ok' : 'warn';
    const nodeVal = str(node.version, '未知');

    const ffDot = ff.available && ff.meetsMinimum ? 'ok' : (ff.available ? 'warn' : 'err');
    const ffVal = ff.available
      ? `${str(ff.version, '?')} ${ff.meetsMinimum ? '(≥5.0)' : '(<5.0)'}`
      : '不可用';

    const fpDot = fp.available ? 'ok' : 'err';
    const fpVal = fp.available ? str(fp.version, '可用') : '不可用';

    const loginDot = env.loggedIn === true ? 'ok' : 'warn';
    const loginVal = env.loggedIn === true ? '已登录' : '未登录';
    syncAuthButton(env.loggedIn === true);

    bar.append(
      makeTelemetryItem('Node.js', nodeVal, nodeDot),
      makeTelemetryItem('FFmpeg', ffVal, ffDot),
      makeTelemetryItem('ffprobe', fpVal, fpDot),
      makeTelemetryItem('登录状态', loginVal, loginDot),
    );

    const ffDetail = ff.available
      ? `${str(ff.version, '未知')}（${ff.meetsMinimum ? '满足 ≥ 5.0' : '低于 5.0 要求'}）`
      : '不可用';

    addEnvRow(dl, '运行时', `${str(env.runtime, 'node-native')} · ${str(env.platform, '')}/${str(env.arch, '')}`);
    addEnvRow(dl, 'Node.js', `${nodeVal}${node.meetsMinimum !== false ? '（满足 ≥ 18.0）' : '（低于 18.0）'}`, false);
    addEnvRow(dl, 'FFmpeg', ffDetail, false);
    addEnvRow(dl, 'FFmpeg 路径', str(ff.path, '未找到'));
    addEnvRow(dl, 'ffprobe', fp.available ? `${str(fp.version, '未知')}（可用）` : '不可用', false);
    addEnvRow(dl, 'ffprobe 路径', str(fp.path, '未找到'));
    addEnvRow(dl, '下载保存目录', str(env.downloadDir, 'downloads/'));
    addEnvRow(
      dl,
      '登录会话',
      env.loggedIn === true
        ? `已登录（${str(session.fileName, 'bili-session.json')}${session.updatedAt ? ` · 更新于 ${formatTimestamp(session.updatedAt)}` : ''}）`
        : '未登录（游客模式仅可下载部分低画质）',
      false,
    );
    syncDownloadDirDisplay(env);
    syncFfmpegPathDisplay(env);

    if (env.loggedIn !== true) {
      loginAlert.hidden = false;
      $('login-alert-text').textContent = `当前未登录 B 站账号。${str(env.loginHint, '点击右上角「扫码登录」即可获取高清晰度与字幕')}。`;
    } else {
      loginAlert.hidden = true;
    }

    const issues = [];
    if (node.meetsMinimum === false) issues.push(`Node.js 版本过低：${nodeVal}（需要 ≥ 18.0）`);
    if (!ff.available || !ff.meetsMinimum) issues.push(`FFmpeg 不可用或低于 5.0：${str(ff.error, str(ff.version, '未知'))}`);
    if (!fp.available) issues.push(`ffprobe 不可用：${str(fp.error, '未知')}`);

    if (issues.length > 0) {
      envAlert.hidden = false;
      $('env-alert-text').textContent = issues.join('\n');
    } else {
      envAlert.hidden = true;
    }
  }

  async function refreshEnv() {
    $('sync-clock').textContent = '检测中…';
    $('refresh-env').disabled = true;
    try {
      const data = await requestJson('/api/env');
      setOfflineState(false);
      renderEnvironment(data, false);
      $('sync-clock').textContent = `已同步 ${formatClock()}`;
    } catch (err) {
      if (isNetworkFailure(err)) {
        setOfflineState(true, err.message);
        renderEnvironment(null, true);
        $('sync-clock').textContent = '服务离线';
      } else {
        setOfflineState(false);
        renderEnvironment(null, false);
        $('env-alert').hidden = false;
        $('env-alert-text').textContent = `环境读取失败：${err.message}`;
        $('sync-clock').textContent = '检测异常';
      }
    } finally {
      $('refresh-env').disabled = false;
    }
  }

  /* -------------------------------------------------------
     Job State Management & Queue Rendering
     ------------------------------------------------------- */
  function selectedJob() {
    return store.selectedId ? store.jobs.get(store.selectedId) : null;
  }

  function upsertJob(job) {
    if (!job || !job.id) return;
    const prev = store.jobs.get(job.id) || {};
    store.jobs.set(job.id, {
      ...prev,
      ...job,
      options: { ...(job.options || prev.options || {}) },
      files: Array.isArray(job.files) ? job.files : (prev.files || []),
    });
    store.order = [job.id, ...store.order.filter((id) => id !== job.id)];
  }

  function syncJobList(list) {
    const alive = new Set();
    for (const job of list) {
      if (!job || !job.id) continue;
      alive.add(job.id);
      const prev = store.jobs.get(job.id) || {};
      store.jobs.set(job.id, {
        ...prev,
        ...job,
        options: { ...(job.options || prev.options || {}) },
        files: Array.isArray(job.files) ? job.files : (prev.files || []),
      });
    }
    store.order = list.filter((j) => j && j.id).map((j) => j.id);
    for (const id of [...store.jobs.keys()]) {
      if (alive.has(id)) continue;
      closeStream(id);
      store.jobs.delete(id);
      store.logs.delete(id);
      store.lastEventId.delete(id);
      store.doneIds.delete(id);
    }
  }

  function makeStatusBadge(status, cancelRequested) {
    const key = STATUS_LABELS[status] ? status : 'queued';
    const badge = makeEl('span', `status-badge status-${key}`);
    const dot = makeEl('span', 'dot');
    if (key === 'running') dot.classList.add('cyan', 'pulse');
    else if (key === 'succeeded') dot.classList.add('ok');
    else if (key === 'failed') dot.classList.add('err');
    else dot.classList.add('cancel');
    dot.setAttribute('aria-hidden', 'true');

    const text = key === 'running' && cancelRequested ? '取消中' : STATUS_LABELS[key];
    badge.append(dot, document.createTextNode(text));
    return badge;
  }

  function renderQueue() {
    const list = $('job-list');
    list.replaceChildren();

    const total = store.order.length;
    let active = 0;
    for (const id of store.order) {
      const j = store.jobs.get(id);
      if (j && (j.status === 'queued' || j.status === 'running')) active += 1;
    }
    $('job-count').textContent = active > 0 ? `${total} 项 · ${active} 运行中` : `${total} 项`;
    $('jobs-empty').hidden = total > 0;

    for (const id of store.order) {
      const job = store.jobs.get(id);
      if (!job) continue;

      const isSelected = id === store.selectedId;
      const li = makeEl('li', `job-row${isSelected ? ' is-selected' : ''}`);
      li.dataset.jobRow = id;
      li.setAttribute('role', 'listitem');

      const top = makeEl('div', 'job-row-top');
      const ident = makeEl('div', 'job-row-ident');
      ident.append(
        makeStatusBadge(job.status, job.cancelRequested === true),
        makeEl('span', 'job-shortid', `#${shortId(job.id)}`),
      );
      top.append(ident, makeEl('span', 'job-time', formatTimestamp(job.createdAt)));
      li.append(top);

      const displayTarget = job.bvid && job.input && job.input !== job.bvid
        ? `${job.bvid} · ${job.input}`
        : str(job.input, '未知输入');
      li.append(makeEl('p', 'job-target', displayTarget));

      const tags = makeEl('div', 'job-tags');
      const opts = job.options || {};
      if (opts.quality && opts.quality !== 'default' && QUALITY_LABELS[opts.quality]) {
        tags.append(makeEl('span', 'tag tag-quality', QUALITY_LABELS[opts.quality]));
      }
      tags.append(makeEl('span', 'tag', opts.allPages ? '全部选集 / 分P' : '仅第 1 P'));
      if (opts.danmaku) tags.append(makeEl('span', 'tag', '弹幕 XML'));
      if (opts.subtitle) tags.append(makeEl('span', 'tag', '字幕 SRT'));
      if (Array.isArray(job.files) && job.files.length > 0) {
        tags.append(makeEl('span', 'tag tag-files', `${job.files.length} 个产物`));
      }
      li.append(tags);

      if (job.message || job.error) {
        const msgText = job.error && job.error !== job.message
          ? `${job.message ? `${job.message} · ` : ''}${job.error}`
          : str(job.message, str(job.error));
        li.append(makeEl('p', `job-msg-line${job.error ? ' is-error' : ''}`, msgText));
      }

      const actions = makeEl('div', 'job-actions');
      actions.append(makeActionButton(
        isSelected ? '当前查看' : '查看详情',
        `btn btn-xs${isSelected ? ' btn-selected' : ' btn-ghost'}`,
        'select',
        { id },
        isSelected,
      ));

      if (job.status === 'queued' || job.status === 'running') {
        actions.append(makeActionButton(
          job.cancelRequested ? '取消中…' : '取消任务',
          'btn btn-xs btn-danger',
          'cancel',
          { id },
          job.cancelRequested === true,
        ));
      }

      if (Array.isArray(job.files) && job.files.length > 0) {
        actions.append(makeActionButton('打开文件夹', 'btn btn-xs btn-ghost', 'open-job', { id }));
      }

      li.append(actions);
      list.append(li);
    }
  }

  /* -------------------------------------------------------
     Console Logs & Probe Inspector Rendering
     ------------------------------------------------------- */
  function renderSseStatus(job) {
    const pill = $('sse-pill');
    const dot = pill.querySelector('.dot');
    const label = pill.querySelector('.sse-text');
    if (!job) {
      pill.hidden = true;
      return;
    }
    pill.hidden = false;
    dot.className = 'dot';
    const st = store.streamState.get(job.id);
    if (TERMINAL_STATES.has(job.status) || store.doneIds.has(job.id)) {
      dot.classList.add('cancel');
      label.textContent = '流已结束';
    } else if (st === 'open') {
      dot.classList.add('ok', 'pulse');
      label.textContent = 'SSE 已连接';
    } else if (st === 'reconnecting') {
      dot.classList.add('warn', 'pulse');
      label.textContent = '重连中';
    } else {
      dot.classList.add('cyan');
      label.textContent = '连接中';
    }
  }

  function renderLogs() {
    const pre = $('log-console');
    const job = selectedJob();
    $('log-job-id').textContent = job ? `#${shortId(job.id)}` : '';
    renderSseStatus(job);

    if (!job) {
      pre.className = 'console-pre is-empty';
      pre.textContent = '在左侧任务队列中选择一项，实时终端将在此输出下载与 FFmpeg 混流日志。';
      $('copy-log').disabled = true;
      return;
    }

    const lines = store.logs.get(job.id) || [];
    if (lines.length === 0) {
      pre.className = 'console-pre is-empty';
      pre.textContent = TERMINAL_STATES.has(job.status)
        ? '该任务没有记录到日志输出。'
        : '等待任务输出实时日志…';
      $('copy-log').disabled = true;
      return;
    }

    $('copy-log').disabled = false;
    pre.className = 'console-pre';
    const frag = document.createDocumentFragment();
    const visible = lines.slice(-LOG_CAP);
    for (const entry of visible) {
      const isErr = entry.stream === 'stderr';
      const row = makeEl('span', `log-row${isErr ? ' is-stderr' : ''}`);
      row.append(
        makeEl('span', 'log-prefix', isErr ? 'ERR' : 'OUT'),
        document.createTextNode(`${entry.line}\n`),
      );
      frag.append(row);
    }
    pre.replaceChildren(frag);

    if (store.autoScroll) {
      pre.scrollTop = pre.scrollHeight;
    }
  }

  function makeSpecCell(label, value, tone = '') {
    const cell = makeEl('div', 'spec-cell');
    cell.append(
      makeEl('div', 'spec-label', label),
      makeEl('div', `spec-val${tone ? ` is-${tone}` : ''}`, value),
    );
    return cell;
  }

  function renderProbeResults() {
    const container = $('probe-results');
    const summary = $('probe-summary');
    container.replaceChildren();
    const job = selectedJob();
    $('probe-job-id').textContent = job ? `#${shortId(job.id)}` : '';

    if (!job) {
      summary.hidden = true;
      const empty = makeEl('div', 'empty-block');
      empty.append(
        makeEl('p', 'empty-title', '尚未选择任务'),
        makeEl('p', 'empty-desc', '选中任意任务后，将在此展示 ffprobe 音画双流验片参数与归档路径。'),
      );
      container.append(empty);
      return;
    }

    const parts = [];
    if (job.status === 'queued') parts.push('排队等待串行执行');
    else if (job.status === 'running') parts.push(job.cancelRequested ? '正在取消进程组' : '正在下载并混流');
    if (job.message) parts.push(job.message);
    if (job.error && job.error !== job.message) parts.push(job.error);
    if (job.needsLogin && job.loginHint && job.loginHint !== job.error) parts.push(job.loginHint);
    if (Number.isInteger(job.exitCode)) parts.push(`exitCode=${job.exitCode}`);
    if (parts.length === 0) parts.push(STATUS_LABELS[job.status] || '暂无摘要');

    summary.hidden = false;
    summary.className = 'probe-summary';
    if (job.error) summary.classList.add('is-error');
    else if (job.status === 'succeeded') summary.classList.add('is-ok');
    summary.textContent = parts.join(' · ');

    const files = Array.isArray(job.files) ? job.files : [];
    if (files.length === 0) {
      const empty = makeEl('div', 'empty-block');
      if (job.status === 'queued' || job.status === 'running') {
        empty.append(
          makeEl('p', 'empty-title', '等待任务结束'),
          makeEl('p', 'empty-desc', '下载归档完成后将自动调用本机 ffprobe 进行音画双流校验。'),
        );
      } else {
        empty.append(
          makeEl('p', 'empty-title', '无可验片的新产物'),
          makeEl('p', 'empty-desc', '本次任务未检测到新增或变更的 .mp4 文件。'),
        );
        const btn = makeActionButton('打开 downloads 目录', 'btn btn-sm btn-ghost', 'open-job', { id: job.id });
        btn.style.marginTop = '8px';
        empty.append(btn);
      }
      container.append(empty);
      return;
    }

    const list = makeEl('div', 'probe-list');
    for (const file of files) {
      const item = makeEl('article', `probe-item${file && file.ok ? '' : ' is-error'}`);

      const head = makeEl('div', 'probe-item-head');
      head.append(makeEl('h3', 'probe-name', baseName(file.path)));

      const badges = makeEl('div', 'probe-badges');
      const cat = archiveCategory(file.path);
      if (cat) badges.append(makeEl('span', 'archive-badge', `downloads/${cat}`));
      badges.append(makeEl(
        'span',
        `status-badge ${file.ok ? 'status-succeeded' : 'status-failed'}`,
        file.ok ? '验片通过' : '验片未通过',
      ));
      head.append(badges);
      item.append(head);

      const grid = makeEl('div', 'spec-grid');
      let streamLabel = '未知';
      let streamTone = '';
      if (typeof file.hasVideo === 'boolean' || typeof file.hasAudio === 'boolean') {
        if (file.hasVideo && file.hasAudio) {
          streamLabel = '视频 + 音频';
          streamTone = 'ok';
        } else if (file.hasVideo) {
          streamLabel = '仅视频流';
          streamTone = 'err';
        } else if (file.hasAudio) {
          streamLabel = '仅音频流';
          streamTone = 'err';
        } else {
          streamLabel = '音画缺失';
          streamTone = 'err';
        }
      }

      grid.append(
        makeSpecCell('音画双流', streamLabel, streamTone),
        makeSpecCell('分辨率', str(file.resolution, '未知')),
        makeSpecCell('视频编码', str(file.videoCodec, '未知')),
        makeSpecCell('音频编码', str(file.audioCodec, '未知')),
        makeSpecCell('容器格式', str(file.formatName, '未知')),
        makeSpecCell('时长', formatDuration(file.duration)),
        makeSpecCell('文件体积', formatBytes(file.size)),
        makeSpecCell('平均码率', estimateBitrate(file.size, file.duration) || '—'),
      );
      item.append(grid);

      if (Array.isArray(file.warnings) && file.warnings.length > 0) {
        item.append(makeEl('div', 'probe-warn', `告警：${file.warnings.join('；')}`));
      }

      const pathBar = makeEl('div', 'probe-path-bar');
      pathBar.append(
        makeEl('span', 'probe-path', str(file.path, '未知路径')),
        makeActionButton('打开所在文件夹', 'btn btn-xs btn-ghost', 'open-file', { path: file.path || '' }, !file.path),
      );
      item.append(pathBar);
      list.append(item);
    }

    container.append(list);
  }

  function renderSelectedPane() {
    renderLogs();
    renderProbeResults();
  }

  /* -------------------------------------------------------
     SSE Live Streaming with lastEventId Replay
     ------------------------------------------------------- */
  function closeStream(jobId) {
    const es = store.streams.get(jobId);
    if (es) {
      es.close();
      store.streams.delete(jobId);
    }
    store.streamState.set(jobId, 'closed');
    if (store.selectedId === jobId) renderSseStatus(selectedJob());
  }

  function onSseMessage(jobId, type, event) {
    const job = store.jobs.get(jobId);
    if (!job) {
      closeStream(jobId);
      return;
    }

    const incomingId = Number(event.lastEventId || 0);
    const seenId = store.lastEventId.get(jobId) || 0;
    if (incomingId && incomingId <= seenId) return;
    if (incomingId) store.lastEventId.set(jobId, incomingId);

    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch (_) {
      return;
    }

    if (type === 'log') {
      const arr = store.logs.get(jobId) || [];
      arr.push({ stream: payload.stream === 'stderr' ? 'stderr' : 'stdout', line: str(payload.line) });
      if (arr.length > LOG_CAP) arr.splice(0, arr.length - LOG_CAP);
      store.logs.set(jobId, arr);
      if (store.selectedId === jobId) renderLogs();
      return;
    }

    if (type === 'status') {
      if (payload.status) job.status = payload.status;
      if (Object.prototype.hasOwnProperty.call(payload, 'message')) job.message = payload.message;
      if (Object.prototype.hasOwnProperty.call(payload, 'error')) job.error = payload.error;
      if (Object.prototype.hasOwnProperty.call(payload, 'cancelRequested')) {
        job.cancelRequested = payload.cancelRequested === true;
      }
      renderQueue();
      if (store.selectedId === jobId) renderSelectedPane();
      return;
    }

    if (type === 'probe') {
      job.files = Array.isArray(payload.files) ? payload.files : [];
      renderQueue();
      if (store.selectedId === jobId) renderProbeResults();
      return;
    }

    if (type === 'done') {
      if (payload.status) job.status = payload.status;
      if (Object.prototype.hasOwnProperty.call(payload, 'exitCode')) job.exitCode = payload.exitCode;
      job.needsLogin = payload.needsLogin === true;
      job.loginHint = payload.loginHint || null;
      job.message = payload.message || null;
      job.error = payload.error || null;
      if (payload.finishedAt) job.finishedAt = payload.finishedAt;
      if (Array.isArray(payload.files)) job.files = payload.files;
      store.doneIds.add(jobId);
      renderQueue();
      if (store.selectedId === jobId) renderSelectedPane();
      closeStream(jobId);
      refreshJobs(false);
    }
  }

  function connectStream(jobId) {
    if (store.streams.has(jobId) || store.doneIds.has(jobId)) return;
    const lastId = store.lastEventId.get(jobId) || 0;
    const url = `/api/jobs/${encodeURIComponent(jobId)}/events${lastId > 0 ? `?lastEventId=${lastId}` : ''}`;
    const es = new EventSource(url);
    store.streams.set(jobId, es);
    store.streamState.set(jobId, 'connecting');
    if (store.selectedId === jobId) renderSseStatus(selectedJob());

    es.onopen = () => {
      store.streamState.set(jobId, 'open');
      if (store.selectedId === jobId) renderSseStatus(selectedJob());
    };
    for (const type of ['status', 'log', 'probe', 'done']) {
      es.addEventListener(type, (ev) => onSseMessage(jobId, type, ev));
    }
    es.onerror = () => {
      if (store.doneIds.has(jobId)) {
        closeStream(jobId);
      } else {
        store.streamState.set(jobId, 'reconnecting');
        if (store.selectedId === jobId) renderSseStatus(selectedJob());
      }
    };
  }

  /* -------------------------------------------------------
     Actions
     ------------------------------------------------------- */
  function selectJob(id) {
    if (!store.jobs.has(id)) return;
    store.selectedId = id;
    renderQueue();
    renderSelectedPane();
    if (!store.doneIds.has(id)) connectStream(id);
  }

  async function refreshJobs(showErrors = true) {
    if (store.refreshingJobs) return;
    store.refreshingJobs = true;
    try {
      const data = await requestJson('/api/jobs');
      if (store.offline) setOfflineState(false);
      syncJobList(Array.isArray(data.jobs) ? data.jobs : []);

      if ((!store.selectedId || !store.jobs.has(store.selectedId)) && store.order.length > 0) {
        store.selectedId = store.order[0];
      } else if (store.order.length === 0) {
        store.selectedId = null;
      }

      for (const job of store.jobs.values()) {
        if (!TERMINAL_STATES.has(job.status)) connectStream(job.id);
      }
      if (store.selectedId && !store.doneIds.has(store.selectedId)) {
        connectStream(store.selectedId);
      }

      renderQueue();
      renderSelectedPane();
      if (showErrors) setQueueNotice('');
    } catch (err) {
      if (isNetworkFailure(err)) {
        setOfflineState(true, err.message);
        if (showErrors) setQueueNotice('本地服务未连接，无法获取任务列表', true);
      } else if (showErrors) {
        setQueueNotice(`任务列表刷新失败：${err.message}`, true);
      }
    } finally {
      store.refreshingJobs = false;
    }
  }

  async function submitJob(event) {
    event.preventDefault();
    const inputEl = $('job-input');
    const raw = inputEl.value;
    const verdict = checkInputBasic(raw);
    if (!verdict.ok) {
      inputEl.classList.add('is-invalid');
      inputEl.focus();
      setFormFeedback(verdict.message, 'error');
      return;
    }
    inputEl.classList.remove('is-invalid');

    const payload = {
      input: raw,
      quality: $('opt-quality').value || 'default',
      allPages: $('opt-all-pages').checked,
      danmaku: $('opt-danmaku').checked,
      subtitle: $('opt-subtitle').checked,
    };

    $('submit-job').disabled = true;
    setFormFeedback('正在加入下载队列…');
    try {
      const data = await requestJson('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const job = data.job;
      upsertJob(job);
      store.logs.set(job.id, []);
      store.lastEventId.set(job.id, 0);
      store.doneIds.delete(job.id);
      selectJob(job.id);

      inputEl.value = '';
      syncClearButton();
      setFormFeedback(`已入队 #${shortId(job.id)}`, 'ok');
      toast(`已加入下载队列 #${shortId(job.id)}`);
      await refreshJobs(false);
    } catch (err) {
      if (isNetworkFailure(err)) {
        setOfflineState(true, err.message);
        setFormFeedback('提交失败：无法连接本地服务（127.0.0.1:3460）', 'error');
      } else {
        inputEl.classList.add('is-invalid');
        setFormFeedback(`提交失败：${err.message}`, 'error');
      }
    } finally {
      $('submit-job').disabled = false;
    }
  }

  async function cancelJob(id) {
    setQueueNotice('');
    try {
      const data = await requestJson(`/api/jobs/${encodeURIComponent(id)}/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      });
      upsertJob(data.job);
      renderQueue();
      if (store.selectedId === id) renderSelectedPane();
      toast(`已请求取消 #${shortId(id)}`);
    } catch (err) {
      setQueueNotice(`取消失败：${err.message}`, true);
      toast(`取消失败：${err.message}`, true);
      await refreshJobs(false);
    }
  }

  async function openFolder(payload) {
    try {
      const data = await requestJson('/api/open-folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      toast(`已打开：${baseName(data.opened)}`);
    } catch (err) {
      setQueueNotice(`打开失败：${err.message}`, true);
      toast(`打开失败：${err.message}`, true);
    }
  }

  async function copyLogs() {
    const job = selectedJob();
    if (!job) return;
    const entries = store.logs.get(job.id) || [];
    if (entries.length === 0) return;
    const text = entries.map((e) => `[${e.stream}] ${e.line}`).join('\n');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = makeEl('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.append(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      const label = $('copy-log').querySelector('.copy-text');
      if (label) {
        label.textContent = '已复制';
        setTimeout(() => { label.textContent = '复制日志'; }, 1400);
      }
      toast('已复制当前任务日志');
    } catch (_) {
      toast('复制失败，请手动选中复制', true);
    }
  }

  function syncClearButton() {
    $('clear-input').hidden = !$('job-input').value;
  }

  function toggleDrawer() {
    store.drawerOpen = !store.drawerOpen;
    $('env-drawer').hidden = !store.drawerOpen;
    const btn = $('toggle-drawer');
    btn.setAttribute('aria-expanded', String(store.drawerOpen));
    btn.querySelector('.drawer-label').textContent = store.drawerOpen ? '收起详情' : '环境详情';
  }

  /* -------------------------------------------------------
     QR Code Login Modal
     ------------------------------------------------------- */
  function stopQrPolling() {
    if (store.qrPollTimer) {
      clearTimeout(store.qrPollTimer);
      store.qrPollTimer = null;
    }
    store.qrPolling = false;
  }

  function setQrStatus(text, tone = '', dotClass = 'cyan pulse') {
    const pill = $('qr-status');
    const dot = pill.querySelector('.dot');
    const label = $('qr-status-text');
    pill.className = `qr-status-pill${tone ? ` is-${tone}` : ''}`;
    if (dot) dot.className = `dot ${dotClass}`;
    if (label) label.textContent = text;
  }

  function closeAuthModal() {
    stopQrPolling();
    store.qrModalOpen = false;
    store.qrKey = null;
    $('qr-modal').hidden = true;
  }

  async function pollQrOnce() {
    if (!store.qrModalOpen || !store.qrKey || store.qrPolling) return;
    store.qrPolling = true;
    const activeKey = store.qrKey;
    try {
      const data = await requestJson(`/api/auth/qrcode/poll?qrcodeKey=${encodeURIComponent(activeKey)}`);
      if (!store.qrModalOpen || store.qrKey !== activeKey) return;

      if (data.status === 'waiting') {
        setQrStatus(str(data.message, '请使用哔哩哔哩 App 扫码'), '', 'cyan pulse');
        store.qrPollTimer = setTimeout(pollQrOnce, 1500);
      } else if (data.status === 'scanned') {
        setQrStatus(str(data.message, '已扫码，请在手机上点击确认登录'), 'warn', 'warn pulse');
        store.qrPollTimer = setTimeout(pollQrOnce, 1500);
      } else if (data.status === 'expired') {
        setQrStatus(str(data.message, '二维码已过期，请点击刷新'), 'err', 'err');
        stopQrPolling();
      } else if (data.status === 'confirmed' || data.loggedIn === true) {
        setQrStatus('登录成功，正在刷新状态…', 'ok', 'ok');
        stopQrPolling();
        toast('B 站账号登录成功');
        await refreshEnv();
        setTimeout(() => {
          if (store.qrModalOpen) closeAuthModal();
        }, 650);
      } else {
        setQrStatus(str(data.message, '扫码状态异常，请刷新重试'), 'err', 'err');
        stopQrPolling();
      }
    } catch (err) {
      if (!store.qrModalOpen || store.qrKey !== activeKey) return;
      setQrStatus(`轮询失败：${err.message}`, 'err', 'err');
      store.qrPollTimer = setTimeout(pollQrOnce, 2500);
    } finally {
      store.qrPolling = false;
    }
  }

  async function startQrScan() {
    stopQrPolling();
    store.qrKey = null;
    $('qr-logged-in-panel').hidden = true;
    $('qr-scan-panel').hidden = false;
    const stage = $('qr-stage');
    stage.className = 'qr-stage is-loading';
    stage.textContent = '正在获取二维码…';
    setQrStatus('正在获取二维码…', '', 'cyan pulse');
    $('qr-refresh-btn').disabled = true;

    try {
      const data = await requestJson('/api/auth/qrcode', { method: 'POST' });
      if (!store.qrModalOpen) return;
      if (!window.BiliQR || typeof window.BiliQR.toSvg !== 'function') {
        throw new Error('二维码渲染模块未加载');
      }
      store.qrKey = data.qrcodeKey;
      stage.className = 'qr-stage';
      stage.innerHTML = window.BiliQR.toSvg(data.url, { margin: 4 });
      setQrStatus('请使用哔哩哔哩 App 扫码', '', 'cyan pulse');
      store.qrPollTimer = setTimeout(pollQrOnce, 1500);
    } catch (err) {
      if (!store.qrModalOpen) return;
      stage.className = 'qr-stage is-error';
      stage.textContent = '二维码获取失败';
      setQrStatus(`获取失败：${err.message}`, 'err', 'err');
    } finally {
      $('qr-refresh-btn').disabled = false;
    }
  }

  function openAuthModal(forceScan = false) {
    store.qrModalOpen = true;
    $('qr-modal').hidden = false;
    const isLoggedIn = Boolean(store.env && store.env.loggedIn === true);
    if (isLoggedIn && !forceScan) {
      stopQrPolling();
      $('qr-scan-panel').hidden = true;
      $('qr-logged-in-panel').hidden = false;
      const updatedAt = store.env && store.env.session && store.env.session.updatedAt;
      $('qr-session-meta').textContent = updatedAt
        ? `会话保存在本机 bili-session.json（更新于 ${formatTimestamp(updatedAt)}）。`
        : '会话保存在本机 bili-session.json，可用于获取高清晰度与字幕。';
    } else {
      startQrScan();
    }
  }

  async function handleLogout() {
    $('qr-logout-btn').disabled = true;
    try {
      await requestJson('/api/auth/logout', { method: 'POST' });
      toast('已退出登录并清除本地会话');
      closeAuthModal();
      await refreshEnv();
    } catch (err) {
      toast(`退出失败：${err.message}`, true);
    } finally {
      $('qr-logout-btn').disabled = false;
    }
  }

  /* -------------------------------------------------------
     Download Directory Settings Modal
     ------------------------------------------------------- */
  function syncDownloadDirDisplay(env) {
    const el = $('download-dir-display');
    const footer = $('footer-archive-path');
    const dir = env && env.downloadDir ? String(env.downloadDir) : '';
    const isCustom = Boolean(env && env.isCustomDownloadDir);
    if (el) {
      el.textContent = isCustom && dir ? dir : 'downloads/（默认）';
      el.title = dir || 'downloads/';
    }
    if (footer) {
      const prefix = isCustom && dir ? `${dir.replace(/[\\/]+$/, '')}/` : 'downloads/';
      footer.replaceChildren(
        document.createTextNode('归档路径：'),
        makeEl('span', 'mono', `${prefix}videos/`),
        document.createTextNode(' · '),
        makeEl('span', 'mono', `${prefix}danmaku/`),
        document.createTextNode(' · '),
        makeEl('span', 'mono', `${prefix}subtitles/`),
      );
    }
  }

  function setDirFeedback(message, tone = '') {
    const el = $('dir-feedback');
    if (!el) return;
    el.textContent = message || '';
    el.className = 'form-feedback';
    if (tone === 'error') el.classList.add('is-error');
    else if (tone === 'ok') el.classList.add('is-ok');
  }

  function openDirModal() {
    store.dirModalOpen = true;
    $('dir-modal').hidden = false;
    setDirFeedback('');
    const input = $('dir-path-input');
    input.value = store.env && store.env.downloadDir ? store.env.downloadDir : '';
    input.focus();
    input.select();
  }

  function closeDirModal() {
    store.dirModalOpen = false;
    $('dir-modal').hidden = true;
    setDirFeedback('');
  }

  async function saveDownloadDirSetting(dirValue) {
    $('dir-save-btn').disabled = true;
    $('dir-reset-btn').disabled = true;
    setDirFeedback('正在保存…');
    try {
      const data = await requestJson('/api/settings/download-dir', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadDir: dirValue }),
      });
      if (store.env) {
        store.env.downloadDir = data.downloadDir;
        store.env.isCustomDownloadDir = data.isCustom;
      }
      syncDownloadDirDisplay({ downloadDir: data.downloadDir, isCustomDownloadDir: data.isCustom });
      toast(data.isCustom ? `保存目录已更新：${data.downloadDir}` : '已恢复默认保存目录（downloads/）');
      closeDirModal();
      await refreshEnv();
    } catch (err) {
      setDirFeedback(`保存失败：${err.message}`, 'error');
    } finally {
      $('dir-save-btn').disabled = false;
      $('dir-reset-btn').disabled = false;
    }
  }

  async function pickDownloadDir() {
    $('dir-pick-btn').disabled = true;
    setDirFeedback('正在打开系统文件夹选择窗口…');
    try {
      const data = await requestJson('/api/settings/pick-dir', { method: 'POST' });
      if (data.canceled || !data.path) {
        setDirFeedback('');
        return;
      }
      $('dir-path-input').value = data.path;
      setDirFeedback('已选中目录，点击「保存路径」生效', 'ok');
    } catch (err) {
      setDirFeedback(`无法打开选择器：${err.message}`, 'error');
    } finally {
      $('dir-pick-btn').disabled = false;
    }
  }

  /* -------------------------------------------------------
     FFmpeg Path Settings Modal
     ------------------------------------------------------- */
  function syncFfmpegPathDisplay(env) {
    const el = $('ffmpeg-path-display');
    if (!el) return;
    const ff = env && env.ffmpeg ? env.ffmpeg : {};
    const customPath = env && env.ffmpegPath ? String(env.ffmpegPath) : '';
    const isCustom = Boolean(env && env.isCustomFfmpeg && customPath);
    if (isCustom) {
      el.textContent = customPath;
      el.title = `自定义：${customPath}`;
    } else if (ff.available && ff.path) {
      el.textContent = '自动检测（可用）';
      el.title = `自动检测：${ff.path}`;
    } else {
      el.textContent = '未找到（点击指定）';
      el.title = '未检测到 ffmpeg，可手动指定 ffmpeg.exe 路径';
    }
  }

  function setFfmpegFeedback(message, tone = '') {
    const el = $('ffmpeg-feedback');
    if (!el) return;
    el.textContent = message || '';
    el.className = 'form-feedback';
    if (tone === 'error') el.classList.add('is-error');
    else if (tone === 'ok') el.classList.add('is-ok');
  }

  function openFfmpegModal() {
    store.ffmpegModalOpen = true;
    $('ffmpeg-modal').hidden = false;
    setFfmpegFeedback('');
    const input = $('ffmpeg-path-input');
    const current = (store.env && store.env.ffmpegPath)
      || (store.env && store.env.ffmpeg && store.env.ffmpeg.path)
      || '';
    input.value = current;
    input.focus();
    input.select();
  }

  function closeFfmpegModal() {
    store.ffmpegModalOpen = false;
    $('ffmpeg-modal').hidden = true;
    setFfmpegFeedback('');
  }

  async function saveFfmpegPathSetting(pathValue) {
    $('ffmpeg-save-btn').disabled = true;
    $('ffmpeg-reset-btn').disabled = true;
    setFfmpegFeedback('正在校验并保存…');
    try {
      const data = await requestJson('/api/settings/ffmpeg-path', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ffmpegPath: pathValue }),
      });
      toast(data.isCustomFfmpeg ? '已保存自定义 FFmpeg 路径' : '已恢复自动检测 FFmpeg');
      closeFfmpegModal();
      await refreshEnv();
    } catch (err) {
      setFfmpegFeedback(`保存失败：${err.message}`, 'error');
    } finally {
      $('ffmpeg-save-btn').disabled = false;
      $('ffmpeg-reset-btn').disabled = false;
    }
  }

  async function pickFfmpegBinary() {
    $('ffmpeg-pick-btn').disabled = true;
    setFfmpegFeedback('正在打开系统文件选择窗口…');
    try {
      const data = await requestJson('/api/settings/pick-ffmpeg', { method: 'POST' });
      if (data.canceled || !data.path) {
        setFfmpegFeedback('');
        return;
      }
      $('ffmpeg-path-input').value = data.path;
      setFfmpegFeedback('已选中文件，点击「保存路径」生效', 'ok');
    } catch (err) {
      setFfmpegFeedback(`无法打开选择器：${err.message}`, 'error');
    } finally {
      $('ffmpeg-pick-btn').disabled = false;
    }
  }

  /* -------------------------------------------------------
     Event Wiring & Boot
     ------------------------------------------------------- */
  $('auth-btn').addEventListener('click', () => openAuthModal(false));
  $('alert-login-btn').addEventListener('click', () => openAuthModal(true));
  $('qr-close').addEventListener('click', closeAuthModal);
  $('qr-cancel-btn').addEventListener('click', closeAuthModal);
  $('qr-refresh-btn').addEventListener('click', startQrScan);
  $('qr-switch-account').addEventListener('click', startQrScan);
  $('qr-logout-btn').addEventListener('click', handleLogout);
  $('qr-modal').addEventListener('click', (ev) => {
    if (ev.target === $('qr-modal')) closeAuthModal();
  });

  $('change-dir-btn').addEventListener('click', openDirModal);
  $('dir-close').addEventListener('click', closeDirModal);
  $('dir-cancel-btn').addEventListener('click', closeDirModal);
  $('dir-pick-btn').addEventListener('click', pickDownloadDir);
  $('dir-save-btn').addEventListener('click', () => saveDownloadDirSetting($('dir-path-input').value));
  $('dir-reset-btn').addEventListener('click', () => saveDownloadDirSetting(''));
  $('dir-path-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      saveDownloadDirSetting($('dir-path-input').value);
    }
  });
  $('dir-modal').addEventListener('click', (ev) => {
    if (ev.target === $('dir-modal')) closeDirModal();
  });

  $('change-ffmpeg-btn').addEventListener('click', openFfmpegModal);
  $('ffmpeg-close').addEventListener('click', closeFfmpegModal);
  $('ffmpeg-cancel-btn').addEventListener('click', closeFfmpegModal);
  $('ffmpeg-pick-btn').addEventListener('click', pickFfmpegBinary);
  $('ffmpeg-save-btn').addEventListener('click', () => saveFfmpegPathSetting($('ffmpeg-path-input').value));
  $('ffmpeg-reset-btn').addEventListener('click', () => saveFfmpegPathSetting(''));
  $('ffmpeg-path-input').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      saveFfmpegPathSetting($('ffmpeg-path-input').value);
    }
  });
  $('ffmpeg-modal').addEventListener('click', (ev) => {
    if (ev.target === $('ffmpeg-modal')) closeFfmpegModal();
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape') {
      if (store.qrModalOpen) closeAuthModal();
      if (store.dirModalOpen) closeDirModal();
      if (store.ffmpegModalOpen) closeFfmpegModal();
    }
  });

  $('refresh-env').addEventListener('click', refreshEnv);
  $('toggle-drawer').addEventListener('click', toggleDrawer);
  $('retry-offline').addEventListener('click', () => boot());
  $('refresh-jobs').addEventListener('click', () => refreshJobs(true));
  $('job-form').addEventListener('submit', submitJob);

  $('job-input').addEventListener('input', () => {
    syncClearButton();
    $('job-input').classList.remove('is-invalid');
    if ($('form-feedback').classList.contains('is-error')) setFormFeedback('');
  });

  $('clear-input').addEventListener('click', () => {
    const el = $('job-input');
    el.value = '';
    el.classList.remove('is-invalid');
    setFormFeedback('');
    syncClearButton();
    el.focus();
  });

  $('auto-scroll').addEventListener('change', (ev) => {
    store.autoScroll = ev.target.checked;
    if (store.autoScroll) {
      const pre = $('log-console');
      pre.scrollTop = pre.scrollHeight;
    }
  });

  $('copy-log').addEventListener('click', copyLogs);

  $('job-list').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-action]');
    if (btn) {
      const id = btn.dataset.id;
      if (btn.dataset.action === 'select') selectJob(id);
      else if (btn.dataset.action === 'cancel') cancelJob(id);
      else if (btn.dataset.action === 'open-job') openFolder({ jobId: id });
      return;
    }
    const row = ev.target.closest('[data-job-row]');
    if (row && row.dataset.jobRow) selectJob(row.dataset.jobRow);
  });

  $('probe-results').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-action]');
    if (!btn) return;
    if (btn.dataset.action === 'open-file' && btn.dataset.path) {
      openFolder({ path: btn.dataset.path });
    } else if (btn.dataset.action === 'open-job' && btn.dataset.id) {
      openFolder({ jobId: btn.dataset.id });
    }
  });

  async function boot() {
    await Promise.all([refreshEnv(), refreshJobs(true)]);
  }

  syncClearButton();
  renderProbeResults();
  boot();

  setInterval(() => {
    if (!document.hidden) refreshJobs(false);
  }, 3000);
  setInterval(() => {
    if (!document.hidden) refreshEnv();
  }, 30000);
})();
