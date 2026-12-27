(() => {
  'use strict';

  const TOKEN = window.__BRIDGE_TOKEN__ || '';
  const PORT = window.__BRIDGE_PORT__ || location.port;
  // In magpie web the console is served through the plugin page's proxied
  // service path (/_magpie/plugin/<token>/_magpie/service/), so every API
  // call has to stay under that prefix instead of the server's root.
  const SERVICE_BASE = (() => {
    const marker = '/_magpie/service/';
    const path = location.pathname || '';
    const at = path.indexOf(marker);
    return at >= 0 ? path.slice(0, at + marker.length) : '/';
  })();
  const apiPath = (pathname) => SERVICE_BASE + String(pathname).replace(/^\/+/, '');
  const $ = (id) => document.getElementById(id);
  const tokenHeader = 'x-magpiebridge-token';
  const STATES = {
    connected: {label: '已连接', kind: 'connected'},
    standby: {label: '等待模型', kind: 'standby'},
    disconnected: {label: '未连接', kind: 'idle'},
    paused: {label: '已暂停', kind: 'paused'},
    error: {label: '错误', kind: 'error'},
    stopped: {label: '已停止', kind: 'idle'}
  };
  const MODES = {default: '默认模式', lite: '轻量模式'};
  const HTTP_PROTOCOLS = {
    auto: '自动（跟随 Grok Build 默认，不改写设置）',
    'http1.1': 'HTTP/1.1（SSE，兜底）',
    'http1.0': 'HTTP/1.0（轮询）',
    http2: 'HTTP/2'
  };
  const NETWORK_SOURCES = {
    'cursor-structured-log': 'Cursor 结构化日志',
    'daemon-log': 'grok-agents daemon 日志',
    'legacy-network-log': '旧版 Agent Host 网络日志'
  };
  const AGENT_REVIEW_BUDGETS = Object.freeze({
    economy: '省（约 50K）',
    standard: '标准（约 100K）',
    deep: '深入（约 200K）'
  });
  // Keep verbatim in sync with REVIEW_INSTRUCTIONS in the engine
  // (server/src/api/cursor/bugbot.rs); it is only used to seed the editor and
  // to recognise "unchanged default".
  const DEFAULT_AGENT_REVIEW_INSTRUCTIONS = `You are a senior code reviewer. Review the provided git diff for real defects: correctness bugs, security issues, resource leaks, race conditions, broken error handling, and violations of the surrounding code's contracts.

You work in rounds and reply with exactly one JSON object per round:
- To inspect the repository (read-only): {"action":"tool","tool":"read|grep|ls","path":"relative/path","pattern":"regex","glob":"*.rs"}
  Use it only when the diff and context files are not enough. Prefer read on files that appear in the diff.
- To finish: {"action":"final","summary":"one sentence summary","issues":[{"title":"short title","description":"what is wrong and why it matters","severity":"high|medium|low","category":"correctness|security|performance|reliability|other","confidence":0.0,"file":"relative path","start_line":1,"end_line":1}]}

Rules:
- Only report issues you can point at in the diff, the context files, or a tool result.
- Do not report style preferences, naming, formatting, or speculative concerns.
- Prefer a few high-confidence findings over many weak ones.
- Use an empty issues array when you find nothing. Do not wrap the JSON in markdown fences.`;
  const AGENT_REVIEW_INSTRUCTIONS_LIMIT = 16000;

  // Two different locks: `busy` is this page's own request, `serverBusy` is
  // the control server's exclusive job. The server lock is authoritative and
  // survives reloads and other panels, so both disable the same controls.
  // `cleanupJob` tracks a detached cleanup whose HTTP request already ended;
  // it keeps this page locked while the worker reports progress.
  let busy = null;
  let serverBusy = null;
  let cleanupJob = null;
  let updatePollTimer = null;
  let updatePollFailures = 0;
  const CLEANUP_SEEN = 'cursor-bridge.cleanupSeen';

  function isBusy() {
    return !!(busy || serverBusy || cleanupJob);
  }

  const CLEANUP_PHASES = {
    starting: '正在启动清理',
    stopping: '正在暂停桥接',
    cleaning: '正在清理数据',
    backup: '正在备份数据库',
    deleting: '正在删除数据',
    vacuum: '正在压缩数据库',
    check: '正在校验数据库',
    restarting: '正在重启桥接',
    done: '清理完成',
    failed: '清理失败'
  };

  function cleanupPhaseText(phase) {
    return CLEANUP_PHASES[phase] || (phase ? `正在执行 ${phase}` : '正在清理');
  }

  function cleanupElapsed(startedAt) {
    const from = Number.isFinite(startedAt) ? startedAt : Date.now();
    const total = Math.max(0, Math.round((Date.now() - from) / 1000));
    const minutes = Math.floor(total / 60);
    return minutes ? `${minutes} 分 ${total % 60} 秒` : `${total} 秒`;
  }
  let serviceSupported = true;
  let settingsFilled = false;
  let httpProtocolDirty = false;
  let modelNamesFilled = false;
  let modelNamesLoading = false;
  let modelNamesRetryAt = 0;
  let dragRow = null;
  let dragSnapshot = null;
  let pollTimer = null;
  let lastOverview = null;
  let dbData = null;
  let dbLoading = false;
  let callsData = null;
  let callsLoading = false;
  let agentModels = {at: 0, models: null, connected: null};
  let pendingClean = null;
  let cleaning = false;
  let agentCli = {at: 0, data: null, loading: false};
  let remoteSsh = {at: 0, data: null, loading: false};
  let grokCli = {at: 0, data: null, loading: false};

  function applyTheme() {
    const params = new URLSearchParams(location.search);
    const theme = params.get('theme');
    document.documentElement.dataset.theme = theme === 'dark' || theme === 'light'
      ? theme
      : (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    const raw = params.get('tokens');
    if (!raw) return;
    try {
      const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0));
      const tokens = JSON.parse(new TextDecoder().decode(bytes));
      for (const [key, value] of Object.entries(tokens)) {
        if (value) document.documentElement.style.setProperty(`--magpie-${key}`, String(value));
      }
    } catch { /* keep the built-in palette */ }
  }

  // The token is minted once per control-service process (see
  // control/server.js) and inlined into the HTML only. When Magpie restarts
  // the plugin host, rebinds the port, or the plugin is reloaded, a console
  // page that is already open keeps the old token and every /api call is
  // refused with 403 「控制口令无效」. Reloading the page fetches the HTML —
  // and with it the current token — again. A short cooldown keeps a second
  // 403 (e.g. a proxy in between) from looping reloads forever.
  const RELOAD_MARK = 'bridge-token-reload-at';
  const RELOAD_COOLDOWN = 15000;

  function reloadForStaleToken() {
    const now = Date.now();
    let last = 0;
    try { last = Number(sessionStorage.getItem(RELOAD_MARK)) || 0; } catch { /* storage is optional */ }
    if (now - last < RELOAD_COOLDOWN) return false;
    try { sessionStorage.setItem(RELOAD_MARK, String(now)); } catch { /* storage is optional */ }
    location.reload();
    return true;
  }

  async function api(pathname, {method = 'GET', body} = {}) {
    const response = await fetch(apiPath(pathname), {
      method,
      headers: {'content-type': 'application/json', [tokenHeader]: TOKEN},
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store'
    });
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok || !data || data.ok === false) {
      const stale = response.status === 403 && data?.error === '控制口令无效';
      if (stale && reloadForStaleToken()) {
        // The page is about to be replaced; hold the caller instead of
        // flashing a failure the user cannot act on.
        return new Promise(() => {});
      }
      const error = new Error(stale
        ? '控制口令已过期：请点击「刷新页面」重新加载控制台'
        : (data?.error || `HTTP ${response.status}`));
      error.stale = stale;
      // A 409 busy response is not a failure to alarm about: callers use the
      // structured lock info to explain what is running and when to retry.
      error.status = response.status;
      error.code = data?.code || null;
      error.payload = data;
      throw error;
    }
    return data;
  }

  function timeText(value) {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function shorten(value, most = 44) {
    const text = String(value || '');
    return text.length > most ? `…${text.slice(-(most - 1))}` : text;
  }

  // The overview shows endpoints as 127.0.0.1:58160; the full URL stays in
  // the hover title so the grid never truncates "http://..." mid-address.
  function endpointText(value) {
    return String(value || '').replace(/^https?:\/\//, '') || '—';
  }

  // The release directory is .../releases/0.2.85-TvWzm4; only the basename
  // changes between installs. The absolute path stays in the hover title.
  function releaseName(value) {
    return String(value || '').split(/[\\/]/).filter(Boolean).pop() || '';
  }

  function uptimeText(seconds) {
    const total = Math.max(0, Math.round(Number(seconds) || 0));
    if (total < 60) return `${total} 秒`;
    if (total < 3600) return `${Math.floor(total / 60)} 分钟`;
    const hours = Math.floor(total / 3600);
    // One column fits "PID 92888 · 2 小时"; minute precision stays in the tooltip.
    if (hours < 24) return `${hours} 小时`;
    return `${Math.floor(hours / 24)} 天`;
  }

  // Never surface the account name in the console: every absolute path from
  // the server is shown with its home directory collapsed to "~".
  function prettyPath(value) {
    return String(value || '')
      .replace(/^\/(?:Users|home)\/[^/\s]+\//, '~/')
      .replace(/^[A-Za-z]:\\Users\\[^\\\s]+\\/i, '~\\');
  }

  function prettyText(value) {
    return String(value || '')
      .replace(/\/(?:Users|home)\/[^/\s]+\//g, '~/')
      .replace(/[A-Za-z]:\\Users\\[^\\\s]+\\/gi, '~\\');
  }

  function bytes(value) {
    if (!Number.isFinite(value)) return '—';
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(2)} GB`;
  }

  function setBusy(value) {
    const locked = !!(value || isBusy());
    for (const id of ['start', 'stop', 'status', 'restart', 'forceReset', 'agentConnect', 'saveModelNames', 'updateRun']) {
      if ($(id)) $(id).disabled = locked;
    }
    for (const button of document.querySelectorAll('.row-save')) button.disabled = locked;
    if (!serviceSupported) {
      $('start').disabled = true;
      $('restart').disabled = true;
    }
    $('busy').hidden = !locked;
    $('busy').textContent = serverBusy && !busy
      ? (serverBusy.label === '数据库清理'
        ? `正在执行「数据库清理」${serverBusy.phase ? ` · ${cleanupPhaseText(serverBusy.phase)}` : ''} · 已耗时 ${cleanupElapsed(Date.now() - (serverBusy.elapsedMs || 0))}…`
        : `正在执行「${serverBusy.label}」，请稍候…`)
      : '执行中，请稍候…';
    updateDbControls();
  }

  function numberText(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
  }

  function dbTable(headers, rows) {
    const table = document.createElement('table');
    table.className = 'db-table';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const text of headers) {
      const th = document.createElement('th');
      th.textContent = text;
      headRow.append(th);
    }
    head.append(headRow);
    const body = document.createElement('tbody');
    for (const cells of rows) {
      const row = document.createElement('tr');
      for (const cell of cells) {
        const td = document.createElement('td');
        if (cell && typeof cell === 'object') {
          td.textContent = String(cell.text ?? '');
          if (cell.mono) td.className = 'mono';
          if (cell.tone === 'warn') td.classList.add('warn');
          if (cell.title) td.title = cell.title;
        } else {
          td.textContent = String(cell ?? '');
        }
        row.append(td);
      }
      body.append(row);
    }
    table.append(head, body);
    return table;
  }

  function updateDbControls() {
    const unavailable = dbLoading || isBusy() || !dbData?.exists;
    const locked = cleaning || !!cleanupJob;
    for (const button of document.querySelectorAll('[data-clean]')) button.disabled = unavailable;
    if ($('dbRefresh')) $('dbRefresh').disabled = dbLoading || isBusy();
    if ($('dbDeep')) $('dbDeep').disabled = dbLoading || isBusy();
    if ($('cleanDays')) $('cleanDays').disabled = locked;
    if ($('dbVacuum')) $('dbVacuum').disabled = locked;
    if ($('dbBackup')) $('dbBackup').disabled = locked;
    if ($('dbConfirmType')) $('dbConfirmType').disabled = locked;
    if ($('dbConfirmGo')) {
      $('dbConfirmGo').disabled = locked || !pendingClean
        || (pendingClean.scope === 'all' && $('dbConfirmType').value.trim() !== '清空全部');
    }
    if ($('dbConfirmCancel')) $('dbConfirmCancel').disabled = locked;
  }

  function notice(message, kind = 'ok') {
    const box = $('notice');
    delete box.dataset.auto;
    if (!message) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false;
    box.dataset.kind = kind;
    box.textContent = message;
    // 成功提示是几秒后自动消失的胶囊：连续两条提示时把动画拨回起点，让后一条也完整显示
    for (const animation of box.getAnimations?.() || []) { animation.currentTime = 0; animation.play(); }
  }

  // Request formats feed the engine's model hash, so a format change retires
  // the old model id. A dialog is used instead of the toast because the next
  // step (refresh Cursor's model list and pick again) is easy to miss.
  function showEndpointSavedDialog() {
    const dialog = $('modelEndpointDialog');
    if (dialog && !dialog.open) dialog.showModal();
  }

  async function loadAgentModels({force = false} = {}) {
    if (!force && agentModels.models && Date.now() - agentModels.at < 30000) return;
    $('agentHint').textContent = '正在读取 Magpie 模型目录…';
    try {
      const data = await api('/api/agent/models');
      const select = $('agentModel');
      const previous = select.value;
      select.replaceChildren(...data.models.map((model) => new Option(model.name || model.id, model.id)));
      if (data.current) select.value = data.current;
      else if (previous) select.value = previous;
      agentModels = {at: Date.now(), models: data.models, connected: Array.isArray(data.connected) ? data.connected : null};
      $('agentHint').textContent = data.models.length
        ? '连接后模型会自动同步到 Grok Build 菜单'
        : 'Magpie 里还没有可用的模型；可在 Magpie 添加供应商或模型后再连接';
    } catch (error) {
      agentModels = {at: 0, models: null, connected: null};
      $('agentHint').textContent = `读取模型失败：${error.message}`;
    }
  }

  async function connectAgent() {
    if (isBusy()) return;
    const model = $('agentModel').value;
    if (!model) {
      notice('请先选择一个模型', 'warning');
      return;
    }
    busy = '连接模型';
    setBusy(true);
    $('agentHint').textContent = '正在通过 Magpie 连接模型…';
    try {
      const result = await api('/api/agent/connect', {method: 'POST', body: {model}});
      if (result.overview) render(result.overview);
      notice('已连接模型，模型会自动同步到 Grok Build 菜单；重启 Grok Build 后代理设置生效。', 'ok');
      $('agentHint').textContent = '';
      agentModels = {at: 0, models: null, connected: null};
    } catch (error) {
      $('agentHint').textContent = `连接失败：${error.message}`;
      notice(`连接失败：${error.message}`, 'error');
    } finally {
      busy = null;
      setBusy(false);
      loadStatus({quiet: true});
    }
  }

  function item(label, value, {mono = false, tone = '', title = ''} = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'item';
    const key = document.createElement('span');
    key.className = 'k';
    key.textContent = label;
    const val = document.createElement('span');
    val.className = `v${mono ? ' mono' : ''}${tone ? ` ${tone}` : ''}`;
    val.textContent = value;
    if (title) val.title = title;
    wrap.append(key, val);
    return wrap;
  }

  // The overview carries twenty-ish fields now; one flat list turned into a
  // wall of numbers. It stays a single .grid card: each row has its section
  // head in the first column and the fields in a subgrid spanning the rest,
  // so narrow panels wrap fields under the field columns, not under the head.
  function overviewSection(title, entries) {
    const row = document.createElement('div');
    row.className = 'overview-row';
    const head = document.createElement('div');
    head.className = 'overview-section-head';
    head.textContent = title;
    const items = document.createElement('div');
    items.className = 'overview-section-items';
    items.append(...entries);
    row.append(head, items);
    return row;
  }

  // The CLI cards follow the settings-card layout: a short label with a "?"
  // tip, and a read-only value. Long explanations live in the tip so the two
  // cards stay scannable and the buttons keep the visual weight.
  function statusItem(label, value, {mono = false, tone = '', tip = ''} = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'setting';
    const key = document.createElement('span');
    key.className = 'label';
    key.append(document.createTextNode(label));
    if (tip) {
      const mark = document.createElement('span');
      mark.className = 'tip';
      mark.setAttribute('role', 'button');
      mark.tabIndex = 0;
      mark.setAttribute('aria-label', `${label}说明`);
      mark.dataset.tip = tip;
      mark.textContent = '?';
      key.append(mark);
    }
    const val = document.createElement('span');
    val.className = `field-value${mono ? ' mono' : ''}${tone ? ` ${tone}` : ''}`;
    val.textContent = value;
    wrap.append(key, val);
    return wrap;
  }

  function render(overview, {quiet = false} = {}) {
    lastOverview = overview;
    const runtime = overview.runtime;
    const state = STATES[runtime?.state] || {label: runtime?.state || '未运行', kind: 'idle'};
    $('dot').dataset.state = state.kind === 'idle' ? 'unknown' : state.kind;
    $('port').textContent = PORT;
    const model = runtime?.model || overview.connection?.model || '';
    const models = runtime?.models ?? overview.connection?.models ?? 0;
    $('stateText').textContent = runtime
      ? `${state.label}${model ? ` · ${model}` : ''}${models ? ` · ${models} 个模型` : ''}`
      : (overview.autoSetup?.state === 'running'
        ? '正在自动初始化…'
        : (overview.connection?.exists ? '后台未运行' : '尚未连接'));

    // A missing connection is normal right after install: without provider
    // models the engine runs in standby (等待模型), and connecting a model later
    // syncs it into the menu without pressing 启动.
    const needsModel = overview.serviceSupported !== false && (!overview.connection?.exists || !overview.connection?.enabled);
    $('agentCard').hidden = !needsModel;
    if (needsModel) loadAgentModels();

    const autoSetup = overview.autoSetup;
    const autoText = autoSetup?.state === 'running'
      ? '正在自动初始化桥接后台（首次安装或升级），完成后会自动启动…'
      : (autoSetup?.state === 'failed'
        ? `后台初始化失败：${autoSetup.error || '未知错误'}；请点「启动」重试。`
        : '');
    const warning = runtime?.warning || runtime?.reason || '';
    if (warning) notice(warning, runtime?.state === 'error' ? 'error' : 'warning');
    else if (autoText) {
      notice(autoText, autoSetup.state === 'failed' ? 'error' : 'info');
      $('notice').dataset.auto = autoSetup.state;
    } else if (!quiet || $('notice').dataset.kind === 'warning' || $('notice').dataset.auto) notice('');

    serviceSupported = overview.serviceSupported !== false;
    for (const id of ['start', 'restart']) {
      $(id).disabled = isBusy() || !serviceSupported;
      $(id).title = serviceSupported ? '' : '当前平台暂不支持自动安装后台服务';
    }
    const active = !!overview.supervisor?.alive || !!overview.engine?.alive;
    $('stop').disabled = isBusy() || !serviceSupported || !active;
    $('stop').title = active ? '停止后台并还原 Grok Build 代理' : '后台未运行';

    const configuredMode = runtime?.mode || overview.settings?.values?.runMode || 'default';
    const engineMode = runtime?.engineMode || null;
    const switching = engineMode && engineMode !== configuredMode;
    const engineModeText = MODES[engineMode || configuredMode] || configuredMode;
    // null means no engine is running yet; the flag is only known once it starts.
    const engineOfficialModels = runtime?.engineOfficialModels ?? null;
    // The catalogue mode is applied by restarting the engine, so show the
    // pending state while the saved value and the running engine disagree.
    const configuredOfficialModels = overview.settings?.values?.showOfficialModels;
    const officialSwitching = engineOfficialModels !== null
      && typeof configuredOfficialModels === 'boolean'
      && engineOfficialModels !== configuredOfficialModels;
    const officialModelsText = engineOfficialModels === null
      ? '—'
      : `${engineOfficialModels ? '官方 + Magpie' : '仅 Magpie'}${officialSwitching ? ' · 切换中' : ''}`;
    // A background process started by an older plugin build ignores settings
    // fields it does not know about. Make that visible instead of letting a
    // save look applied when the running supervisor cannot see it.
    const installedVersion = overview.version || overview.installation?.version || null;
    const runtimeVersion = runtime?.version || null;
    const versionMismatch = !!(installedVersion && runtimeVersion && runtimeVersion !== installedVersion);
    const versionText = installedVersion || '—';
    const liteCache = runtime?.liteCache || null;
    const configuredMemoryLimit = overview.settings?.values?.memoryLimitMB || 512;
    const databaseText = engineMode === 'lite'
      ? (liteCache && Number.isFinite(liteCache.liveBytes)
        ? `内存 ${bytes(liteCache.liveBytes)} / ${Math.round((liteCache.limitBytes || configuredMemoryLimit * 1048576) / 1048576)} MB${liteCache.overLimit ? ' · 活跃超限' : ''}`
        : `内存 · 上限 ${configuredMemoryLimit} MB`)
      : (overview.database ? `${bytes(overview.database.size)} · bridge.db` : '未创建');
    const retention = overview.retention;
    const retentionTitle = !retention
      ? '尚未运行'
      : (retention.error
        ? `上次失败 · ${shorten(retention.error)}`
        : `上次 ${timeText(retention.at)} · 调用 ${numberText(retention.calls)} / 会话 ${numberText(retention.sessions)}${retention.blobsDeleted ? ` / 内容块 ${numberText(retention.blobsDeleted)}` : ''}`);
    const retentionText = retention && !retention.error ? timeText(retention.at) : '—';
    const cursor = overview.cursor;
    const cursorText = cursor?.version
      ? `${cursor.version}${cursor.tested ? ' · 已实测' : ' · 未验证'}`
      : '未检测到';
    // Cursor's Agent Host log tells why it picked HTTP/1.1 or HTTP/2; without
    // it the console would have to guess whether the proxy settings or Cursor
    // itself forced the downgrade.
    const network = overview.cursorNetwork;
    const configuredProtocol = overview.settings?.values?.httpProtocol || 'auto';
    const configuredProtocolLabel = HTTP_PROTOCOLS[configuredProtocol] || configuredProtocol;
    const expectedProtocol = configuredProtocol === 'http1.1' ? 'http1_sse'
      : configuredProtocol === 'http1.0' ? 'http1_poll'
      : configuredProtocol === 'http2' ? 'http2'
      : null;
    const protocolMismatch = !!(network && expectedProtocol && network.protocol && network.protocol !== expectedProtocol);
    const networkText = network?.label || '未检测到';
    const networkSource = network?.source ? `数据来源：${NETWORK_SOURCES[network.source] || network.source}` : '';
    const networkTitle = `${network?.detail
      || '尚未读到 Grok Build 的协议日志（支持 3.34+ 结构化日志、grok-agents daemon 日志与旧版 Agent Host 网络日志）；启动 Grok Build 并产生一次请求后，这里会显示实际协议与原因。'}`
      + ` 控制台「请求协议选择」：${configuredProtocolLabel}。${networkSource ? ` ${networkSource}。` : ''}`
      + (protocolMismatch ? ' 当前实际协议与所选协议不一致：桥接正在自动重载 Grok Build Agent Host 完成切换（约 2–4 秒）；若长时间未变化，请查看后台日志。' : '');

    const engineVersion = overview.engine?.version || null;
    const overviewRoot = $('overview');
    overviewRoot.replaceChildren(
      overviewSection('运行状态', [
        item('后台服务', overview.serviceSupported === false
          ? `当前平台（${overview.platform || '未知'}）不支持`
          : (overview.launchAgent?.registered ? (overview.launchAgent.state || '已加载') : '未加载'),
          {tone: overview.serviceSupported === false || !overview.launchAgent?.registered ? 'warn' : 'ok'}),
        item('后台监视器', overview.supervisor.alive
          ? `运行中 · PID ${overview.supervisor.pid}`
          : '未运行', {tone: overview.supervisor.alive ? 'ok' : 'warn'}),
        item('原生引擎', overview.engine.alive
          ? `运行中 · PID ${overview.engine.pid}`
          : (runtime?.state === 'error'
            ? '启动失败'
            : (runtime?.state === 'connected' || runtime?.state === 'standby'
              ? '启动中…'
              : (overview.supervisor?.alive ? '等待连接' : '未运行'))), {
          tone: overview.engine.alive ? 'ok' : (runtime?.state === 'error' || runtime?.state === 'connected' || runtime?.state === 'standby' ? 'warn' : ''),
          title: !overview.engine.alive && !overview.connection?.exists ? '无模型时引擎会以待机模式启动；配置并连接模型后自动生效' : ''
        }),
        item('控制服务', overview.control.uptime === undefined || overview.control.uptime === null
          ? `PID ${overview.control.pid}`
          : `PID ${overview.control.pid} · ${uptimeText(overview.control.uptime)}`, {
          mono: true,
          title: overview.control.uptime === undefined || overview.control.uptime === null
            ? `PID ${overview.control.pid}`
            : `PID ${overview.control.pid} · 已运行 ${uptimeText(overview.control.uptime)}`
        }),
        item('请求协议', networkText, {
          tone: network?.reason === 'client_session_fallback' || protocolMismatch ? 'warn' : '',
          title: networkTitle
        }),
        item('状态更新', timeText(runtime?.updated))
      ]),
      overviewSection('连接与模型', [
        item('当前模型', model || '—', {title: model || ''}),
        item('模型数', models ? String(models) : '—'),
        item('模型目录', officialModelsText, {tone: officialSwitching ? 'warn' : (engineOfficialModels ? 'ok' : '')}),
        item('运行模式', `${engineModeText}${switching ? ' · 切换中' : ''}`, {tone: switching ? 'warn' : ''}),
        item('Grok Build', cursorText, {tone: cursor?.version && !cursor.tested ? 'warn' : '', title: cursor?.hint || ''}),
        item('代理端口', endpointText(runtime?.proxy), {mono: true, title: runtime?.proxy || ''}),
        item('后端端口', endpointText(runtime?.backend), {mono: true, title: runtime?.backend || ''})
      ]),
      overviewSection('版本与环境', [
        item('版本', versionMismatch ? `${versionText} · 后台 ${runtimeVersion}` : versionText, {
          mono: true,
          tone: versionMismatch ? 'warn' : '',
          title: versionMismatch ? '后台进程仍在运行旧版本：重启后台后，新参数才会生效' : ''
        }),
        item('引擎版本', engineVersion || '—', {
          mono: true,
          title: engineVersion ? '随当前安装发布的底层原生引擎版本（integrity.json 的 engineVersion）' : ''
        }),
        item('release', overview.installation?.release
          ? (releaseName(overview.installation.release) || shorten(prettyPath(overview.installation.release)))
          : '—', {mono: true, title: prettyPath(overview.installation?.release || '')}),
        item('数据库', databaseText, {tone: engineMode === 'lite' ? (liteCache?.overLimit ? 'warn' : 'ok') : ''}),
        item('自动清理', retentionText, {tone: retention?.error ? 'warn' : '', title: retentionTitle}),
        item('安装时间', timeText(overview.installation?.installed))
      ])
    );

    const savedSettings = overview.settings?.values;
    if (!settingsFilled && savedSettings) {
      fillSettings(savedSettings);
      settingsFilled = true;
    } else if (savedSettings?.httpProtocol !== undefined && !httpProtocolDirty) {
      // A protocol switch made inside Grok Build is adopted into
      // bridge-settings.json by the supervisor; mirror it unless the user is
      // mid-edit on this select.
      const select = $('httpProtocol');
      if (select && select.value !== savedSettings.httpProtocol) select.value = savedSettings.httpProtocol;
    }
    renderSettingsState();
    // The card is collapsed by default; only load the catalogue once opened.
    if ($('modelNamesCard')?.open && !modelNamesFilled) loadModelNames(overview);
  }

  function updateMemoryLimitHint(mode) {
    const hint = $('memoryLimitHint');
    if (!hint) return;
    hint.textContent = mode === 'lite'
      ? '当前轻量模式生效中，保存后下一轮回收生效'
      : '切换到轻量模式后生效';
  }

  function fillSettings(values) {
    if (values?.runMode !== undefined) $('runMode').value = values.runMode;
    if (values?.memoryLimitMB !== undefined) $('memoryLimitMB').value = String(values.memoryLimitMB);
    updateMemoryLimitHint(values?.runMode || $('runMode').value);
    if (values?.subagentMode !== undefined) $('subagentMode').value = values.subagentMode;
    if (values?.httpProtocol !== undefined) $('httpProtocol').value = values.httpProtocol;
    if (values?.orcaTakeover !== undefined) $('orcaTakeover').value = values.orcaTakeover;
    if (values?.showOfficialModels !== undefined) $('showOfficialModels').value = values.showOfficialModels ? 'on' : 'off';
    fillAgentReview(values?.agentReview);
    fillAutoReview(values?.autoReview);
    for (const key of ['refreshSeconds', 'gatewayGraceSeconds', 'logLimitMB', 'tracesRetentionDays', 'sessionsRetentionDays']) {
      if (values?.[key] !== undefined) $(key).value = values[key];
    }
  }

  function fillAgentReview(value) {
    const mode = value?.mode === 'magpie' ? 'magpie' : 'official';
    $('agentReviewMode').value = mode;
    const budget = Object.hasOwn(AGENT_REVIEW_BUDGETS, value?.budget) ? value.budget : 'standard';
    $('agentReviewBudget').value = budget;
    const custom = typeof value?.instructions === 'string' ? value.instructions : '';
    $('agentReviewInstructions').value = custom.trim() ? custom : DEFAULT_AGENT_REVIEW_INSTRUCTIONS;
    updateAgentReviewInstructionsHint();
    fillAgentReviewModels(value?.model || '');
    syncAgentReviewControls();
  }

  function updateAgentReviewInstructionsHint() {
    const box = $('agentReviewInstructions');
    const hint = $('agentReviewInstructionsHint');
    if (!box || !hint) return;
    const custom = box.value.trim() !== '' && box.value.trim() !== DEFAULT_AGENT_REVIEW_INSTRUCTIONS.trim();
    hint.textContent = custom ? '已自定义提示词（保存后生效）' : '当前使用默认提示词';
    const state = $('agentReviewState');
    if (state) {
      const mode = $('agentReviewMode')?.value === 'magpie' ? 'Magpie' : '官方';
      state.textContent = `${mode}${custom ? ' · 已自定义提示词' : ''} · 展开编辑`;
    }
  }

  function resetAgentReviewInstructions() {
    const box = $('agentReviewInstructions');
    if (!box) return;
    box.value = DEFAULT_AGENT_REVIEW_INSTRUCTIONS;
    updateAgentReviewInstructionsHint();
  }

  async function saveAgentReviewSettings() {
    const box = $('agentReviewInstructions');
    const hint = $('agentReviewInstructionsHint');
    if (!box) return;
    if (box.value.length > AGENT_REVIEW_INSTRUCTIONS_LIMIT) {
      if (hint) hint.textContent = `提示词不能超过 ${AGENT_REVIEW_INSTRUCTIONS_LIMIT} 个字符`;
      return;
    }
    const instructions = box.value.trim() === DEFAULT_AGENT_REVIEW_INSTRUCTIONS.trim() ? '' : box.value;
    try {
      await api('/api/settings', {
        method: 'POST',
        body: {
          agentReview: {
            mode: $('agentReviewMode')?.value || 'official',
            model: $('agentReviewModel')?.value.trim() || '',
            budget: $('agentReviewBudget')?.value || 'standard',
            instructions
          }
        }
      });
      updateAgentReviewInstructionsHint();
      if (hint) {
        hint.textContent = instructions
          ? '已保存自定义提示词，引擎将在数秒内重启'
          : '已恢复默认提示词，引擎将在数秒内重启';
      }
      loadStatus({quiet: true});
    } catch (error) {
      if (hint) hint.textContent = `保存失败：${error.message}`;
    }
  }

  async function ensureAgentModels() {
    if (!agentModels.models) {
      try {
        const data = await api('/api/agent/models');
        agentModels = {at: Date.now(), models: data.models, connected: Array.isArray(data.connected) ? data.connected : null};
      } catch {
        agentModels = {at: Date.now(), models: [], connected: null};
      }
    }
    return agentModels;
  }

  async function fillModelSelect(selectId, selected) {
    const select = $(selectId);
    if (!select) return;
    const models = await ensureAgentModels();
    const ids = (models.models || []).map((model) => model.id);
    if (selected && !ids.includes(selected)) ids.push(selected);
    select.replaceChildren(...ids.map((id) => new Option(id, id)));
    select.value = selected || '';
  }

  function fillAgentReviewModels(selected) {
    return fillModelSelect('agentReviewModel', selected);
  }

  function syncAgentReviewControls() {
    const mode = $('agentReviewMode');
    const model = $('agentReviewModel');
    if (!mode || !model) return;
    model.disabled = mode.value !== 'magpie';
    updateAgentReviewInstructionsHint();
  }

  function fillAutoReview(value) {
    const mode = value?.mode === 'magpie' ? 'magpie' : 'official';
    $('autoReviewMode').value = mode;
    fillAutoReviewModels(value?.model || '');
    syncAutoReviewControls();
  }

  function fillAutoReviewModels(selected) {
    return fillModelSelect('autoReviewModel', selected);
  }

  function syncAutoReviewControls() {
    const mode = $('autoReviewMode');
    const model = $('autoReviewModel');
    if (!mode || !model) return;
    model.disabled = mode.value !== 'magpie';
    const state = $('autoReviewState');
    if (state) state.textContent = `${mode.value === 'magpie' ? 'Magpie' : '官方'} · 展开后编辑`;
  }

  async function saveAutoReviewSettings() {
    const hint = $('autoReviewHint');
    const mode = $('autoReviewMode')?.value === 'magpie' ? 'magpie' : 'official';
    const model = $('autoReviewModel')?.value.trim() || '';
    if (mode === 'magpie' && !model) {
      if (hint) hint.textContent = '选择 Magpie 模型作为分类器时必须指定模型';
      return;
    }
    try {
      await api('/api/settings', {method: 'POST', body: {autoReview: {mode, model}}});
      if (hint) hint.textContent = '已保存，引擎将在数秒内重启';
      loadStatus({quiet: true});
    } catch (error) {
      if (hint) hint.textContent = `保存失败：${error.message}`;
    }
  }

  // The parameters card is collapsed by default; while closed the summary
  // shows the saved run mode plus a hint that clicking expands the form.
  function renderSettingsState() {
    const mode = lastOverview?.settings?.values?.runMode;
    const card = $('settingsCard');
    const state = $('settingsState');
    if (!mode || !card || !state) return;
    const label = `${MODES[mode] || mode}${lastOverview?.settings?.values?.showOfficialModels ? ' · 含官方模型' : ''}`;
    const text = card.open ? label : `${label} · 展开编辑`;
    if (state.textContent !== text) state.textContent = text;
  }

  // Display names are edited per model id. The catalogue comes from Magpie so
  // a model that has not been connected yet can still be renamed; when the
  // gateway is unreachable, fall back to the models recorded in connection.json.
  async function loadModelNames(overview) {
    if (!overview || modelNamesFilled || modelNamesLoading || Date.now() < modelNamesRetryAt) return;
    modelNamesLoading = true;
    $('modelNamesState').textContent = '正在读取…';
    try {
      let models = agentModels.models?.length ? agentModels.models : null;
      let connected = Array.isArray(agentModels.connected) ? agentModels.connected : null;
      if (!models) {
        try {
          const data = await api('/api/agent/models');
          models = data.models || [];
          connected = Array.isArray(data.connected) ? data.connected : null;
          agentModels = {at: Date.now(), models, connected};
        } catch {
          models = [];
        }
      }
      // `overview.connection.models` is a count; the catalogue itself lives in
      // modelList (fallback for an offline Magpie gateway). Everything in that
      // recorded copy is connected, so it doubles as the connected list.
      if (!models.length) {
        models = overview.connection?.modelList || [];
        connected = models.map((model) => model.id);
      }
      if (!models.length) {
        // Keep the section editable as soon as a catalogue appears, but do not
        // hit the gateway on every two-second status poll while it is down.
        renderModelNameRows([], {}, null);
        modelNamesRetryAt = Date.now() + 15000;
        return;
      }
      renderModelNameRows(models, overview.settings?.values || {}, connected);
      modelNamesFilled = true;
    } catch {
      // A malformed overview must not leave the section half-built and silent.
      renderModelNameRows([], {}, null);
      modelNamesRetryAt = Date.now() + 15000;
    } finally {
      modelNamesLoading = false;
    }
  }

  // Same ranking rule as lib/bridge-settings.js applyModelPreferences: ids in
  // modelOrder keep that order, the rest follow in Magpie catalogue order.
  // Keeping the console's row order equal to the menu order means a save from
  // the table never overwrites the user's order with catalogue order.
  function orderModelRows(models, modelOrder) {
    const rank = new Map((modelOrder || []).map((id, index) => [id, index]));
    return (models || [])
      .map((model, index) => ({model, index}))
      .sort((a, b) => {
        const ra = rank.has(a.model?.id) ? rank.get(a.model.id) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(b.model?.id) ? rank.get(b.model.id) : Number.MAX_SAFE_INTEGER;
        return ra === rb ? a.index - b.index : ra - rb;
      })
      .map((entry) => entry.model);
  }

  function renderModelNameRows(models, saved, connected) {
    const body = $('modelNameRows');
    const savedNames = saved?.modelNames || {};
    const savedEndpoints = saved?.modelEndpoints || {};
    const hidden = new Set(saved?.modelHidden || []);
    const connectedSet = Array.isArray(connected) ? new Set(connected) : null;
    const seen = new Set();
    const rows = [];
    for (const model of orderModelRows(models, saved?.modelOrder)) {
      if (!model?.id || seen.has(model.id)) continue;
      seen.add(model.id);
      const tr = document.createElement('tr');
      tr.draggable = true;
      tr.dataset.modelId = model.id;
      tr.addEventListener('dragstart', (event) => {
        if (isBusy()) {
          event.preventDefault();
          return;
        }
        dragRow = tr;
        dragSnapshot = [...tr.parentElement.children];
        tr.classList.add('dragging');
        event.dataTransfer.effectAllowed = 'move';
        try { event.dataTransfer.setData('text/plain', model.id); } catch {}
      });
      tr.addEventListener('dragend', () => {
        // A drag that ends outside the table never fires drop: restore the
        // previous order instead of leaving an unsaved rearrangement.
        if (dragRow === tr) {
          if (dragSnapshot) tr.parentElement.replaceChildren(...dragSnapshot);
          dragRow = null;
        }
        dragSnapshot = null;
        tr.classList.remove('dragging');
      });
      const dragCell = document.createElement('td');
      dragCell.className = 'drag-col';
      const handle = document.createElement('span');
      handle.className = 'drag-handle';
      handle.textContent = '⋮⋮';
      handle.title = '拖动调整顺序';
      dragCell.append(handle);
      const modelCell = document.createElement('td');
      const modelWrap = document.createElement('span');
      modelWrap.className = 'model-name-wrap';
      const modelName = document.createElement('span');
      modelName.className = 'model-label';
      modelName.textContent = model.name || model.id;
      modelName.title = model.id;
      modelWrap.append(modelName);
      const unconnected = !!connectedSet && !connectedSet.has(model.id);
      if (unconnected) {
        const tag = document.createElement('span');
        tag.className = 'model-offline-tag';
        tag.textContent = '未连接';
        tag.title = '未在 Magpie 中为 Grok Build 勾选该模型，不会出现在 Grok Build 菜单；请在 Magpie 的 Agents 页面勾选';
        modelWrap.append(tag);
      }
      modelCell.append(modelWrap);
      const showCell = document.createElement('td');
      showCell.className = 'show-col';
      const show = document.createElement('input');
      show.type = 'checkbox';
      show.dataset.showModel = model.id;
      show.checked = !hidden.has(model.id);
      show.title = unconnected
        ? '未连接：该模型不在 Magpie 为 Grok Build 选中的模型目录中，不会出现在 Grok Build 菜单'
        : (show.checked ? '在 Grok Build 菜单中显示' : '已从 Grok Build 菜单隐藏');
      showCell.append(show);
      const nameCell = document.createElement('td');
      const input = document.createElement('input');
      input.type = 'text';
      input.maxLength = 80;
      input.draggable = false;
      input.placeholder = model.name || model.id;
      input.dataset.modelId = model.id;
      input.value = savedNames[model.id] || '';
      nameCell.append(input);
      const endpointCell = document.createElement('td');
      const endpointWrap = document.createElement('span');
      endpointWrap.className = 'field select model-endpoint-select';
      const endpoint = document.createElement('select');
      endpoint.dataset.endpointModel = model.id;
      endpoint.title = '指定该模型的请求格式；留空保持桥接默认';
      const endpointModes = [
        ['', '未设置（默认）'],
        ['chat', 'OpenAI Chat'],
        ['responses', 'Responses'],
        ['anthropic', 'Anthropic']
      ];
      for (const [value, label] of endpointModes) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        if ((savedEndpoints[model.id] || '') === value) option.selected = true;
        endpoint.append(option);
      }
      endpointWrap.append(endpoint);
      endpointCell.append(endpointWrap);
      const actionCell = document.createElement('td');
      actionCell.className = 'action-col';
      const rowTest = document.createElement('button');
      rowTest.type = 'button';
      rowTest.className = 'ghost row-test';
      rowTest.dataset.testModel = model.id;
      rowTest.textContent = '测试';
      const rowSave = document.createElement('button');
      rowSave.type = 'button';
      rowSave.className = 'ghost row-save';
      rowSave.dataset.saveModel = model.id;
      rowSave.textContent = '保存';
      actionCell.append(rowTest, rowSave);
      tr.append(dragCell, modelCell, showCell, nameCell, endpointCell, actionCell);
      rows.push(tr);
    }
    body.replaceChildren(...rows);
    $('modelNamesTable').hidden = rows.length === 0;
    const custom = [...seen].filter((id) => savedNames[id]).length;
    const hiddenCount = [...seen].filter((id) => hidden.has(id)).length;
    const unconnectedCount = connectedSet
      ? [...seen].filter((id) => !connectedSet.has(id)).length
      : 0;
    $('modelNamesState').textContent = rows.length
      ? `${rows.length} 个模型${custom ? ` · ${custom} 个自定义` : ''}${hiddenCount ? ` · ${hiddenCount} 个隐藏` : ''}${unconnectedCount ? ` · ${unconnectedCount} 个未连接` : ''}`
      : '当前没有模型目录';
    $('modelNamesHint').textContent = rows.length
      ? '拖动排序、勾选「菜单」、设置显示名与请求格式；「未连接」模型不会出现在 Grok Build 菜单。'
      : '当前没有可用的模型目录；连接模型或刷新页面后即可在这里自定义显示名。';
    filterModelRows();
  }

  function filterModelRows() {
    const term = $('modelSearch').value.trim().toLowerCase();
    for (const row of document.querySelectorAll('#modelNameRows tr')) {
      // Match the model id and its display name only: the row also carries the
      // request-format select, whose option labels ("OpenAI", "Responses"…)
      // would otherwise make every row match a protocol keyword.
      const name = row.querySelector('input[data-model-id]')?.value || '';
      const haystack = `${row.dataset.modelId || ''} ${name}`.toLowerCase();
      row.hidden = !!term && !haystack.includes(term);
    }
  }

  async function loadStatus({quiet = false} = {}) {
    try {
      const data = await api('/api/status');
      // The server's exclusive job is the authoritative lock: a reloaded page
      // or a second panel must show the same "数据库清理" state instead of
      // offering buttons the server would refuse with a 409.
      serverBusy = data.busy || null;
      render(data.overview, {quiet});
      maybeReportCleanup(data);
      setBusy(!!busy);
      // Non-blocking: the switches in the settings card need both CLI states,
      // but a slow `--version` probe must not delay the status render.
      loadAgentCli();
      loadGrokCli();
      loadRemoteSsh();
    } catch (error) {
      if (!quiet) notice(`读取状态失败：${error.message}`, 'error');
      $('dot').dataset.state = 'error';
      // A refused token is not an unreachable service: the page itself is
      // stale and only a reload can fix it.
      $('stateText').textContent = error.stale ? '控制口令已过期，请刷新页面' : '控制服务不可达';
    }
  }

  function output(text, kind = '') {
    const box = $('output');
    box.hidden = false;
    box.dataset.kind = kind;
    box.textContent = text;
  }

  async function runAction(action) {
    if (isBusy()) return;
    if (action !== 'status' && !serviceSupported) {
      notice('当前平台暂不支持自动安装后台服务；可在源码目录直接使用控制台', 'warning');
      return;
    }
    busy = action;
    setBusy(true);
    const label = {start: '启动', stop: '停止', status: '状态', restart: '重启', reset: '强制重置'}[action] || action;
    const win = lastOverview?.platform === 'win32';
    const linux = lastOverview?.platform === 'linux';
    const command = action === 'status'
      ? (win ? 'install.js status' : 'bash setup.command status')
      : (action === 'stop'
        ? (win ? '停止后台进程 + 还原 Grok Build 代理'
          : linux ? 'systemctl --user stop + 停止后台进程 + 还原 Grok Build 代理'
          : 'launchctl bootout + 停止后台进程 + 还原 Grok Build 代理')
        : (action === 'restart'
          ? (win ? '停止后台进程 + install.js setup'
            : linux ? 'systemctl --user stop + 杀掉后台进程 + bash setup.command'
            : 'launchctl bootout + 杀掉后台进程 + bash setup.command')
          : (action === 'reset'
            ? `${win ? '结束所有桥接进程' : 'launchctl bootout + 结束所有桥接进程'} + 备份并重置运行态 + ${win ? 'install.js setup' : 'bash setup.command'}`
            : (win ? 'install.js setup' : 'bash setup.command'))));
    output(`$ ${command}\n执行中…`);
    notice('');
    try {
      const result = await api('/api/action', {method: 'POST', body: {action}});
      const text = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
      output(`${result.ok ? '[成功]' : '[失败]'} ${result.error || ''}\n${text || '（无输出）'}`.trim(), result.ok ? '' : 'error');
      if (result.overview) render(result.overview);
      if (result.ok) {
        if (action === 'reset') {
          const backup = result.reset?.backup ? prettyPath(result.reset.backup) : '';
          const warnings = result.reset?.warnings || [];
          notice(warnings.length
            ? `${label}完成${backup ? `，运行态已备份到 ${backup}` : ''}；注意：${warnings.join('；')}`
            : `${label}完成${backup ? `：运行态已备份到 ${backup}` : ''}，后台已重新启动`,
            warnings.length ? 'warning' : 'ok');
        } else {
          notice(`${label}完成`, 'ok');
        }
      } else {
        notice(`${label}失败：${result.error || '未知错误'}`, 'error');
      }
    } catch (error) {
      const lock = error.code === 'busy' ? error.payload?.busy : null;
      if (lock) {
        // The action never ran: this is a server-side lock, not a failure.
        // Cleanup restarts the bridge itself, so a manual restart is moot.
        const hint = lock.label === '数据库清理'
          ? '数据库清理仍在后台进行，完成后会自动重启桥接，无需手动重启。请稍候再试。'
          : `正在执行「${lock.label}」，请稍候再试。`;
        output(`[等待] ${label}未执行：${hint}`);
        notice(hint, 'warning');
        serverBusy = lock;
        setBusy(!!busy);
      } else {
        output(`[失败] ${error.message}`, 'error');
        notice(`${label}失败：${error.message}`, 'error');
      }
    } finally {
      busy = null;
      setBusy(false);
      loadStatus({quiet: true});
    }
  }

  async function saveSettings(event) {
    event.preventDefault();
    const beforeMode = lastOverview?.settings?.values?.runMode;
    const beforeMemoryLimit = lastOverview?.settings?.values?.memoryLimitMB;
    const beforeSubagentMode = lastOverview?.settings?.values?.subagentMode;
    const beforeHttpProtocol = lastOverview?.settings?.values?.httpProtocol;
    const beforeOfficialModels = lastOverview?.settings?.values?.showOfficialModels;
    const beforeTraces = lastOverview?.settings?.values?.tracesRetentionDays;
    const beforeSessions = lastOverview?.settings?.values?.sessionsRetentionDays;
    // The first /api/status response fills this form, and on Windows the
    // status probe (PowerShell process/registry checks) can take a moment.
    // Saving before it lands must not turn the still-empty inputs into 0 or
    // '' — the server reads those as "invalid" or "reset to default". Post
    // only the fields that actually carry a value; the rest keep the value
    // already stored in bridge-settings.json.
    const body = {};
    for (const key of ['runMode', 'subagentMode', 'orcaTakeover', 'httpProtocol']) {
      if ($(key).value) body[key] = $(key).value;
    }
    if ($('memoryLimitMB')?.value) body.memoryLimitMB = Number($('memoryLimitMB').value);
    if ($('showOfficialModels').value === 'on' || $('showOfficialModels').value === 'off') {
      body.showOfficialModels = $('showOfficialModels').value === 'on';
    }
    // Agent Review settings live in their own card and are saved there, so
    // this form never rewrites them.
    for (const key of ['refreshSeconds', 'gatewayGraceSeconds', 'logLimitMB', 'tracesRetentionDays', 'sessionsRetentionDays']) {
      const raw = $(key).value.trim();
      if (raw !== '') body[key] = Number(raw);
    }
    if (!Object.keys(body).length) {
      $('settingsHint').textContent = '参数尚未加载完成，请稍候再保存';
      loadStatus({quiet: true});
      return;
    }
    try {
      const result = await api('/api/settings', {method: 'POST', body});
      // An old control service (still in memory from before the plugin update)
      // re-serialises only the settings keys it knows and silently drops new
      // ones. Never report "saved" when the response does not echo the value:
      // the supervisor would never see it.
      const dropped = Object.keys(body).filter((key) => (key === 'agentReview' || key === 'autoReview')
        ? JSON.stringify(result.settings?.[key]) !== JSON.stringify(body[key])
        : result.settings?.[key] !== body[key]);
      if (dropped.length) {
        $('settingsHint').textContent = `保存未生效（${dropped.join('、')}）：控制台服务可能仍在运行旧版本，请完全退出并重启 Magpie 后重试`;
        notice('控制台服务没有保存新参数：请重启 Magpie 以重新加载插件。', 'error');
        loadStatus({quiet: true});
        return;
      }
      // Mirror the saved values immediately: the summary and the overview are
      // painted from lastOverview, which the next poll may still fill from a
      // snapshot taken just before the write.
      if (lastOverview?.settings) lastOverview.settings.values = result.settings;
      httpProtocolDirty = false;
      fillSettings(result.settings);
      settingsFilled = true;
      renderSettingsState();
      const modeHint = beforeMode && beforeMode !== result.settings.runMode
        ? '运行模式已变更，引擎将在数秒内自动重启，当前对话可能中断一次；'
        : '';
      const subagentHint = beforeSubagentMode && beforeSubagentMode !== result.settings.subagentMode
        ? '子代理模式已变更，引擎将在数秒内自动重启，下一次 Task 调用生效；'
        : '';
      const httpProtocolHint = beforeHttpProtocol !== undefined && beforeHttpProtocol !== result.settings.httpProtocol
        ? `请求协议选择已变更（${HTTP_PROTOCOLS[result.settings.httpProtocol] || result.settings.httpProtocol}）：正在自动切换（Cursor 设置已更新，Grok Build 传输会热切换，3.34+ 的 grok-agents 会自动重载），无需手动重启 Grok Build，当前对话可能中断一次；`
        : '';
      const officialModelsHint = beforeOfficialModels !== undefined && beforeOfficialModels !== result.settings.showOfficialModels
        ? (result.settings.showOfficialModels
          ? '已开启 Grok Build 官方模型：引擎将在数秒内自动重启并合并官方目录（正在生成的回复可能中断一次）；若模型菜单没有变化，请重新打开模型选择器，仍不生效时重启一次 Grok Build；'
          : '已关闭 Grok Build 官方模型：引擎将在数秒内自动重启，模型列表只保留 Magpie 模型（正在生成的回复可能中断一次）；')
        : '';
      // A background process started by the previous plugin build ignores new
      // settings fields no matter what this (already updated) service writes.
      const staleRuntime = lastOverview?.runtime?.version && lastOverview?.version
        && lastOverview.runtime.version !== lastOverview.version
        ? `后台仍在运行 v${lastOverview.runtime.version}（已安装 v${lastOverview.version}），请点「重启」后新参数才会生效；`
        : '';
      const memoryLimitHint = beforeMemoryLimit !== undefined && beforeMemoryLimit !== result.settings.memoryLimitMB
        ? (result.settings.runMode === 'lite'
          ? `内存上限已设为 ${result.settings.memoryLimitMB} MB，下一轮回收生效；`
          : `内存上限已设为 ${result.settings.memoryLimitMB} MB（切换到轻量模式后生效）；`)
        : '';
      const retentionHint = beforeTraces !== result.settings.tracesRetentionDays || beforeSessions !== result.settings.sessionsRetentionDays
        ? (result.settings.sessionsRetentionDays === 0
          ? '保留策略已更新（会话已设为不自动清理，缓存会持续增长）；'
          : '保留策略已更新，下一轮后台清理生效；')
        : '';
      const orcaHint = result.orca?.pending === 'running'
        ? `Orca 正在运行，${result.settings.orcaTakeover === 'on' ? '接管' : '取消接管'}将在其退出后自动完成；`
        : (result.orca?.reason === 'foreign-override'
          ? 'Orca 已配置自定义 cursor 命令，兜底接管未改动；'
          : (result.orca?.reason === 'error'
            ? `Orca 配置写入失败：${result.orca.error || '未知错误'}；`
            : (result.orca?.reason === 'wrapper-missing'
              ? '未安装 cursor-agent 包装器，已跳过 Orca 兜底接管；'
              : (result.orca?.reason === 'missing'
                ? '未检测到 Orca，接管意图已记录；'
                : (result.orca?.changed
                  ? `Orca 配置已${result.settings.orcaTakeover === 'on' ? '写入' : '移除'}；`
                  : '')))));
      $('settingsHint').textContent = `已保存：${staleRuntime}${modeHint}${memoryLimitHint}${subagentHint}${httpProtocolHint}${officialModelsHint}${retentionHint}${orcaHint}同步间隔与容错下一轮生效，日志上限下次后台启动生效`;
      loadStatus({quiet: true});
      loadAgentCli({force: true});
      loadGrokCli({force: true});
    } catch (error) {
      $('settingsHint').textContent = `保存失败：${error.message}`;
    }
  }

  // Help text lives in data-tip attributes: CSS shows it on hover/focus, and
  // a click pins it for touch screens. Only one tip stays open at a time so
  // the grouped card never turns into a pile of overlapping bubbles.
  function initSettingTips() {
    // One delegated handler covers every tip: the settings form, both CLI
    // cards (rebuilt at runtime) and the title note. Click or Enter pins it.
    const close = () => {
      for (const tip of document.querySelectorAll('.tip.open')) tip.classList.remove('open');
    };
    document.addEventListener('click', (event) => {
      const tip = event.target.closest?.('.tip');
      if (!tip) { close(); return; }
      event.preventDefault();
      const open = !tip.classList.contains('open');
      close();
      if (open) tip.classList.add('open');
    });
    document.addEventListener('keydown', (event) => {
      const tip = event.target.closest?.('.tip');
      if (!tip) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        tip.click();
      } else if (event.key === 'Escape') {
        tip.classList.remove('open');
        tip.blur();
      }
    });
  }

  // Menu preferences live beside the other bridge settings, so every save
  // sends the complete object and changes one part at a time.
  function visibleModelOrder(saved) {
    const visible = [...document.querySelectorAll('#modelNameRows tr')]
      .map((row) => row.dataset.modelId)
      .filter(Boolean);
    const known = new Set(visible);
    return [...visible, ...(saved || []).filter((id) => !known.has(id))];
  }

  async function saveModelSettings(overrides, successText) {
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return null;
    }
    try {
      const result = await api('/api/settings', {method: 'POST', body: {
      runMode: values.runMode,
      memoryLimitMB: values.memoryLimitMB,
      subagentMode: values.subagentMode,
        refreshSeconds: values.refreshSeconds,
        gatewayGraceSeconds: values.gatewayGraceSeconds,
        logLimitMB: values.logLimitMB,
        modelNames: values.modelNames,
        modelOrder: values.modelOrder,
        modelHidden: values.modelHidden,
        modelEndpoints: values.modelEndpoints,
        ...overrides
      }});
      if (lastOverview?.settings) lastOverview.settings.values = result.settings;
      $('modelNamesStatus').textContent = successText;
      loadStatus({quiet: true});
      return result;
    } catch (error) {
      $('modelNamesStatus').textContent = `保存失败：${error.message}`;
      return null;
    }
  }

  // Save every visible row plus the current drag order.
  async function saveModelNames() {
    if (isBusy()) return;
    const inputs = [...document.querySelectorAll('#modelNameRows input[data-model-id]')];
    if (!inputs.length) {
      $('modelNamesStatus').textContent = '当前没有可编辑的模型目录';
      return;
    }
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return;
    }
    // Merge instead of replace: the catalogue may not list every configured
    // model (gateway offline), and those entries must survive a save.
    const names = {...(values.modelNames || {})};
    for (const input of inputs) {
      const id = input.dataset.modelId;
      const value = input.value.trim();
      if (value) names[id] = value;
      else delete names[id];
    }
    const modelHidden = [...document.querySelectorAll('#modelNameRows tr')]
      .filter((row) => row.dataset.modelId && row.querySelector('input[data-show-model]')?.checked === false)
      .map((row) => row.dataset.modelId);
    // Per-model request format: empty value removes the override so the model
    // falls back to the bridge default.
    const modelEndpoints = {...(values.modelEndpoints || {})};
    for (const select of document.querySelectorAll('#modelNameRows select[data-endpoint-model]')) {
      const id = select.dataset.endpointModel;
      const value = select.value;
      if (value) modelEndpoints[id] = value;
      else delete modelEndpoints[id];
    }
    // Request formats feed the engine's model hash, so changing one retires the
    // old model id: the user must refresh Cursor's model list and pick again.
    const previousEndpoints = values.modelEndpoints || {};
    const endpointsChanged = [...new Set([...Object.keys(previousEndpoints), ...Object.keys(modelEndpoints)])]
      .some((id) => (previousEndpoints[id] || '') !== (modelEndpoints[id] || ''));
    busy = '保存模型显示名';
    setBusy(true);
    $('modelNamesStatus').textContent = '正在保存…';
    const result = await saveModelSettings(
      {modelNames: names, modelOrder: visibleModelOrder(values.modelOrder), modelHidden, modelEndpoints},
      '已保存全部显示名、顺序、菜单显示与请求格式'
    );
    busy = null;
    setBusy(false);
    if (result) {
      if (endpointsChanged) {
        showEndpointSavedDialog();
        $('modelNamesStatus').textContent = '请求格式已保存：请到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型';
      }
      for (const input of inputs) input.value = result.settings.modelNames?.[input.dataset.modelId] || '';
    }
  }

  // Row-level save: only this model's display name changes.
  async function saveModelRow(id) {
    if (isBusy()) return;
    const row = [...document.querySelectorAll('#modelNameRows tr')]
      .find((item) => item.dataset.modelId === id);
    const input = row?.querySelector('input[data-model-id]');
    if (!input) return;
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return;
    }
    const names = {...(values.modelNames || {})};
    const value = input.value.trim();
    if (value) names[id] = value;
    else delete names[id];
    // The request format is edited in the same row, so a row save must submit
    // it too; otherwise changing the select and clicking 保存 silently does
    // nothing while 保存全部 is the only path that works.
    const select = row.querySelector('select[data-endpoint-model]');
    const endpoints = {...(values.modelEndpoints || {})};
    const previousEndpoint = endpoints[id] || '';
    const nextEndpoint = select?.value || '';
    if (nextEndpoint) endpoints[id] = nextEndpoint;
    else delete endpoints[id];
    const endpointChanged = previousEndpoint !== nextEndpoint;
    busy = '保存模型设置';
    setBusy(true);
    $('modelNamesStatus').textContent = '正在保存…';
    const result = await saveModelSettings(
      {modelNames: names, modelEndpoints: endpoints},
      endpointChanged
        ? `已保存 ${input.placeholder || id} 的显示名与请求格式`
        : `已保存 ${input.placeholder || id} 的显示名`
    );
    busy = null;
    setBusy(false);
    if (result) {
      input.value = result.settings.modelNames?.[id] || '';
      if (select) select.value = result.settings.modelEndpoints?.[id] || '';
      if (endpointChanged) {
        showEndpointSavedDialog();
        $('modelNamesStatus').textContent = '请求格式已保存：请到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型';
      }
    }
  }

  async function testModelRow(id, button) {
    if (isBusy()) return;
    button.disabled = true;
    button.textContent = '测试中…';
    try {
      const data = await api('/api/agent/test', {method: 'POST', body: {model: id}});
      button.textContent = `${numberText(data.latencyMs)}ms`;
      button.title = String(data.text || '通过');
      $('modelNamesStatus').textContent = `${id} 测试通过 · ${String(data.text || '').slice(0, 80)}`;
    } catch (error) {
      button.textContent = '失败';
      button.title = error.message;
      $('modelNamesStatus').textContent = `${id} 测试失败：${error.message}`;
      notice(`模型测试失败：${error.message}`, 'error');
    } finally {
      button.disabled = false;
    }
  }

  // Dragging saves the order immediately; names are left exactly as configured
  // so an unsaved edit in another row is never committed by a drag.
  async function saveModelOrder() {
    if (isBusy()) return;
    const values = lastOverview?.settings?.values;
    if (!values) {
      $('modelNamesStatus').textContent = '尚未读取到当前设置，请稍后重试';
      return;
    }
    const rows = $('modelNameRows');
    const previous = [...rows.children];
    busy = '保存模型顺序';
    setBusy(true);
    $('modelNamesStatus').textContent = '正在保存顺序…';
    const result = await saveModelSettings(
      {modelOrder: visibleModelOrder(values.modelOrder)},
      '顺序已保存，Grok Build 菜单将在数秒内刷新'
    );
    busy = null;
    setBusy(false);
    if (!result) rows.replaceChildren(...previous);
  }

  // ---- Grok Build 存储（state.vscdb） ----
  let storeOverview = null;
  let storeWorkspaceList = [];
  let storeLoading = false;
  let storeOffset = 0;
  let storeDetail = {id: '', offset: 0, total: 0};
  let storeScanning = '';
  let storeSizeToken = 0;
  let storeRangeReady = false;
  let storeSelected = new Set();
  let storeDeleteIds = [];
  let storeDeleteMode = 'selected';
  const storeScans = new Map();
  const STORE_MESSAGE_CAP = 1500;
  const CHAT_CHUNK = 30;
  const STORE_PAGE_SIZES = [10, 20, 50, 100];
  let storeChat = {messages: [], rendered: 0, id: ''};

  function storePageSize() {
    const value = Number($('storePageSize').value);
    return STORE_PAGE_SIZES.includes(value) ? value : 10;
  }

  function storeWorkspaceName(id) {
    const found = storeWorkspaceList.find((entry) => entry.id === id);
    return found ? found.name : (id ? id.slice(0, 8) : '—');
  }

  async function loadStore() {
    if (storeLoading) return;
    storeLoading = true;
    ensureStoreRangeDefaults();
    $('storeState').textContent = '读取中…';
    try {
      const [overview, workspaces] = await Promise.all([
        api('/api/cursor-store/overview'),
        api('/api/cursor-store/workspaces')
      ]);
      storeOverview = overview;
      storeWorkspaceList = workspaces.workspaces || [];
      renderStore();
      await loadStoreSessions({reset: true});
    } catch (error) {
      $('storeState').textContent = '读取失败';
      $('storeHint').textContent = `读取 Grok Build 存储失败：${error.message}`;
    } finally {
      storeLoading = false;
    }
  }

  function renderStore() {
    const store = storeOverview?.store;
    if (!store || !store.exists) {
      $('storeState').textContent = '未找到';
      $('storeHint').textContent = store
        ? `未找到 Grok Build 数据库：${store.path}。请确认 Grok Build 已安装并至少打开过一次。`
        : '未读取到 Grok Build 存储信息。';
      $('storeSummary').hidden = true;
      $('storeSessions').replaceChildren();
      $('storePager').hidden = true;
      return;
    }
    const composers = store.composers || {};
    $('storeState').textContent = `${bytes(store.file.size)} · ${numberText(composers.total || 0)} 会话`;
    $('storeHint').textContent = '浏览与统计只读，不会在打开面板时扫盘；删除与压缩是显式写操作，执行前必须完全退出 Grok Build。';
    $('storeSummary').replaceChildren(
      item('数据库文件', bytes(store.file.size), {mono: true, title: prettyPath(store.path)}),
      item('WAL / SHM', `${bytes(store.file.wal)} / ${bytes(store.file.shm)}`, {mono: true}),
      item('页数 × 页大小', `${numberText(store.page.pageCount)} × ${numberText(store.page.pageSize)} B`, {mono: true}),
      item('空闲页', numberText(store.page.freelistCount), {mono: true}),
      item('会话总数', numberText(composers.total || 0), {mono: true}),
      item('主 / 子代理', `${numberText((composers.total || 0) - (composers.subagents || 0))} / ${numberText(composers.subagents || 0)}`, {mono: true}),
      item('项目数', numberText(composers.workspaces || 0), {mono: true}),
      item('最近写入', timeText(store.file.updated))
    );
    $('storeSummary').hidden = false;

    const select = $('storeWorkspace');
    const current = select.value;
    const options = [new Option('全部项目', '')];
    for (const workspace of storeWorkspaceList) {
      options.push(new Option(`${workspace.name} · ${workspace.id.slice(0, 6)}`, workspace.id));
    }
    select.replaceChildren(...options);
    select.value = current;

    const free = (store.page.freelistCount || 0) * (store.page.pageSize || 0);
    $('storeScanHint').textContent = free > 0
      ? `按类统计（缓存 2 分钟）· 当前空闲页约 ${bytes(free)}`
      : '按类统计（缓存 2 分钟）· 粗体两类默认 1/16 采样';
    renderStoreScans(storeOverview.categories || []);
    renderStoreActions(storeOverview.actions || []);
  }

  function renderStoreScans(categories) {
    const table = document.createElement('table');
    table.className = 'db-table store-scan-table';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    for (const text of ['类别', '行数', '体积', '操作']) {
      const th = document.createElement('th');
      th.textContent = text;
      headRow.append(th);
    }
    head.append(headRow);
    const body = document.createElement('tbody');
    for (const category of categories) {
      const scan = storeScans.get(category.id);
      const row = document.createElement('tr');
      const name = document.createElement('td');
      name.textContent = category.label;
      name.title = category.hint;
      if (category.heavy) name.className = 'store-heavy';
      const rows = document.createElement('td');
      rows.className = 'mono';
      rows.textContent = scan ? `${scan.sampled ? '≈' : ''}${numberText(scan.rows)}` : '—';
      const size = document.createElement('td');
      size.className = 'mono';
      size.textContent = scan ? bytes(scan.bytes) : '—';
      if (scan) size.title = `${scan.sampled ? '1/16 采样估算' : '精确统计'} · ${numberText(scan.elapsedMs)} ms`;
      const action = document.createElement('td');
      action.className = 'store-scan-actions';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.textContent = storeScanning === category.id ? '统计中…' : (category.heavy ? '估算' : '统计');
      button.disabled = Boolean(storeScanning);
      button.addEventListener('click', () => loadStoreScan(category.id, category.heavy ? 'estimate' : 'exact'));
      action.append(button);
      if (category.heavy && scan) {
        const exact = document.createElement('button');
        exact.type = 'button';
        exact.className = 'ghost';
        exact.textContent = '精确';
        exact.disabled = Boolean(storeScanning);
        exact.addEventListener('click', () => loadStoreScan(category.id, 'exact'));
        action.append(exact);
      }
      row.append(name, rows, size, action);
      body.append(row);
    }
    table.append(head, body);
    $('storeScanBody').replaceChildren(table);
  }

  function renderStoreActions(actions) {
    const wrap = document.createElement('div');
    wrap.className = 'store-actions';
    for (const action of actions) {
      const row = document.createElement('div');
      row.className = 'cleanup-row';
      const copy = document.createElement('div');
      copy.className = 'cleanup-copy';
      const title = document.createElement('strong');
      title.textContent = action.title;
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = action.hint;
      const code = document.createElement('code');
      code.className = 'store-command';
      code.textContent = action.palette;
      copy.append(title, hint, code);
      row.append(copy);
      wrap.append(row);
    }
    $('storeActions').replaceChildren(wrap);
  }

  async function loadStoreScan(category, mode) {
    if (storeScanning) return;
    storeScanning = category;
    renderStoreScans(storeOverview?.categories || []);
    $('storeScanHint').textContent = mode === 'exact'
      ? '精确统计中，内容块类可能需要数分钟，请勿关闭面板…'
      : '估算中（读取 1/16 的行），约 15–30 秒…';
    try {
      const data = await api(`/api/cursor-store/scan?category=${encodeURIComponent(category)}&mode=${mode}`);
      storeScans.set(category, data.scan);
      $('storeScanHint').textContent = `${data.scan.label}：${bytes(data.scan.bytes)} · ${numberText(data.scan.rows)} 行 · ${numberText(data.scan.elapsedMs)} ms${data.scan.cached ? '（缓存）' : ''}`;
    } catch (error) {
      $('storeScanHint').textContent = `统计失败：${error.message}`;
    } finally {
      storeScanning = '';
      renderStoreScans(storeOverview?.categories || []);
    }
  }

  function storeDateValue(date) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  // The custom range starts at "last 30 days" so the Apply button is useful
  // immediately; anything the user cannot parse falls back to "no bound".
  function ensureStoreRangeDefaults() {
    if (storeRangeReady) return;
    storeRangeReady = true;
    const today = new Date();
    $('storeSince').value = storeDateValue(new Date(today.getTime() - 30 * 86400000));
    $('storeUntil').value = storeDateValue(today);
  }

  function storeRangeParams() {
    const value = $('storeRange').value;
    if (value === 'custom') {
      const since = $('storeSince').value ? new Date(`${$('storeSince').value}T00:00:00`).getTime() : 0;
      const until = $('storeUntil').value ? new Date(`${$('storeUntil').value}T23:59:59.999`).getTime() : 0;
      return {
        since: Number.isFinite(since) && since > 0 ? since : 0,
        until: Number.isFinite(until) && until > 0 ? until : 0
      };
    }
    if (value === 'all') return {since: 0, until: 0};
    // recent-N keeps conversations active within N days; older-N keeps the
    // ones that have been idle for at least N days.
    const match = /^(recent|older)-(\d+)$/.exec(value);
    if (!match) return {since: 0, until: 0};
    const days = Number(match[2]);
    if (!Number.isFinite(days) || days <= 0) return {since: 0, until: 0};
    const cutoff = Date.now() - days * 86400000;
    return match[1] === 'recent' ? {since: cutoff, until: 0} : {since: 0, until: cutoff};
  }

  function storeFilterParams(offset, limit) {
    const params = new URLSearchParams({
      kind: $('storeKind').value,
      offset: String(offset),
      limit: String(limit)
    });
    const workspace = $('storeWorkspace').value;
    if (workspace) params.set('workspace', workspace);
    params.set('named', $('storeNamed').value);
    const mode = $('storeMode').value;
    if (mode) params.set('mode', mode);
    const range = storeRangeParams();
    if (range.since) params.set('since', String(range.since));
    if (range.until) params.set('until', String(range.until));
    return params;
  }

  function updateStoreSelection() {
    const count = storeSelected.size;
    $('storeBulk').hidden = count === 0;
    $('storeBulkInfo').textContent = `已选 ${numberText(count)} 个会话`;
  }

  async function loadStoreSessions({reset = false} = {}) {
    if (reset) storeOffset = 0;
    storeSelected.clear();
    updateStoreSelection();
    $('storeListHint').textContent = '读取会话…';
    const pageSize = storePageSize();
    const params = storeFilterParams(storeOffset, pageSize);
    try {
      const data = await api(`/api/cursor-store/sessions?${params}`);
      if (!data.supported) {
        $('storeListHint').textContent = '当前 Grok Build 版本没有 composerHeaders 表，无法列出会话。';
        $('storeSessions').replaceChildren();
        $('storePager').hidden = true;
        return;
      }
      renderStoreSessions(data.sessions || []);
      $('storeListHint').textContent = `共 ${numberText(data.total)} 个会话`;
      const pages = Math.max(1, Math.ceil(data.total / pageSize));
      $('storePager').hidden = data.total === 0;
      $('storePageInfo').textContent = data.total
        ? `第 ${Math.floor(storeOffset / pageSize) + 1} / ${pages} 页`
        : '';
      $('storePrev').disabled = storeOffset <= 0;
      $('storeNext').disabled = storeOffset + pageSize >= data.total;
    } catch (error) {
      $('storeListHint').textContent = `读取会话失败：${error.message}`;
    }
  }

  function renderStoreSessions(sessions) {
    if (!sessions.length) {
      $('storeSessions').replaceChildren(Object.assign(document.createElement('p'), {
        className: 'hint',
        textContent: '没有符合条件的会话。'
      }));
      return;
    }
    const table = document.createElement('table');
    table.className = 'db-table store-sessions';
    const head = document.createElement('thead');
    const headRow = document.createElement('tr');
    const selectAll = document.createElement('input');
    selectAll.type = 'checkbox';
    selectAll.ariaLabel = '选择当前页全部会话';
    selectAll.checked = sessions.every((session) => storeSelected.has(session.id));
    selectAll.addEventListener('change', () => {
      for (const session of sessions) {
        if (selectAll.checked) storeSelected.add(session.id);
        else storeSelected.delete(session.id);
      }
      for (const box of document.querySelectorAll('.store-row-check')) box.checked = selectAll.checked;
      updateStoreSelection();
    });
    const selectAllCell = document.createElement('th');
    selectAllCell.className = 'store-check-cell';
    selectAllCell.append(selectAll);
    headRow.append(selectAllCell);
    for (const text of ['ID', '会话', '项目', '体积', '更新时间', '类型', '']) {
      const th = document.createElement('th');
      th.textContent = text;
      headRow.append(th);
    }
    head.append(headRow);
    const body = document.createElement('tbody');
    for (const session of sessions) {
      const row = document.createElement('tr');
      const check = document.createElement('td');
      check.className = 'store-check-cell';
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.className = 'store-row-check';
      box.checked = storeSelected.has(session.id);
      box.ariaLabel = `选择 ${session.name || session.id.slice(0, 8)}`;
      box.addEventListener('change', () => {
        if (box.checked) storeSelected.add(session.id);
        else storeSelected.delete(session.id);
        updateStoreSelection();
      });
      check.append(box);
      const name = document.createElement('td');
      name.textContent = session.name || `（未命名 ${session.id.slice(0, 8)}）`;
      name.title = session.id;
      const id = document.createElement('td');
      id.className = 'mono store-session-id';
      id.textContent = session.id.slice(0, 8);
      id.title = session.id;
      const workspace = document.createElement('td');
      workspace.textContent = storeWorkspaceName(session.workspaceId);
      workspace.title = session.workspaceId;
      const size = document.createElement('td');
      size.className = 'mono store-size-cell';
      size.dataset.id = session.id;
      size.textContent = '…';
      const updated = document.createElement('td');
      updated.className = 'mono';
      updated.textContent = timeText(session.lastUpdatedAt || session.createdAt);
      const kind = document.createElement('td');
      kind.textContent = session.archived ? '已归档' : (session.subagent ? '子代理' : '主会话');
      const open = document.createElement('td');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'ghost';
      button.textContent = '打开';
      button.addEventListener('click', () => openStoreSession(session.id));
      open.append(button);
      row.append(check, id, name, workspace, size, updated, kind, open);
      body.append(row);
    }
    table.append(head, body);
    $('storeSessions').replaceChildren(table);
    fillSessionSizes(sessions, ++storeSizeToken);
  }

  // Sizes arrive after the list so browsing is never blocked by byte totals:
  // the server resolves the whole page in one statement and caches per session.
  async function fillSessionSizes(sessions, token) {
    const ids = sessions.map((session) => session.id).filter(Boolean);
    if (!ids.length) return;
    try {
      const data = await api(`/api/cursor-store/sizes?ids=${encodeURIComponent(ids.join(','))}`);
      if (token !== storeSizeToken) return;
      for (const cell of document.querySelectorAll('.store-size-cell')) {
        const size = data.sizes?.[cell.dataset.id];
        if (!size) {
          cell.textContent = '—';
          continue;
        }
        cell.textContent = bytes(size.bytes);
        cell.title = `${numberText(size.messages)} 条记录（消息 / 工具 / 分片）+ 会话数据`;
      }
    } catch {
      if (token !== storeSizeToken) return;
      for (const cell of document.querySelectorAll('.store-size-cell')) cell.textContent = '—';
    }
  }

  // ---- 删除与压缩 ----

  function spaceTable(rows) {
    const table = document.createElement('table');
    table.className = 'db-table store-delete-table';
    const body = document.createElement('tbody');
    for (const [label, value] of rows) {
      const row = document.createElement('tr');
      const left = document.createElement('td');
      left.textContent = label;
      const right = document.createElement('td');
      right.textContent = value;
      row.append(left, right);
      body.append(row);
    }
    table.append(body);
    return table;
  }

  function storeDeleteReady() {
    const ready = $('storeDeleteCursor').checked && $('storeDeleteWord').value.trim() === '删除';
    $('storeDeleteGo').disabled = !ready || !storeDeleteIds.length;
  }

  async function openStoreDelete(ids, {mode = 'selected'} = {}) {
    storeDeleteIds = ids;
    storeDeleteMode = mode;
    const dialog = $('storeDeleteDialog');
    $('storeDeleteTitle').textContent = mode === 'filtered' ? '删除筛选结果' : '删除选中会话';
    $('storeDeleteMeta').textContent = `共 ${numberText(ids.length)} 个会话`;
    $('storeDeleteSummary').textContent = '正在统计将删除的数据…';
    $('storeDeleteHint').textContent = '';
    $('storeDeleteHint').className = 'hint';
    $('storeDeleteWord').value = '';
    $('storeDeleteCursor').checked = false;
    $('storeDeleteGo').disabled = true;
    if (!dialog.open) dialog.showModal();
    try {
      const data = await api(`/api/cursor-store/delete-preview?ids=${encodeURIComponent(ids.join(','))}`);
      const preview = data.preview;
      const kinds = Object.entries(preview.kinds)
        .filter(([, value]) => value.rows)
        .map(([kind, value]) => `${kind} ${numberText(value.rows)}`)
        .join(' · ');
      $('storeDeleteSummary').replaceChildren(
        spaceTable([
          ['会话', `${numberText(preview.ids.length)} 个`],
          ['数据行', `${numberText(preview.totalRows)} 行`],
          ['数据体积', bytes(preview.totalBytes)],
          ['数据库大小', bytes(data.size)],
          ['磁盘可用', data.free === null ? '未知' : bytes(data.free)]
        ]),
        Object.assign(document.createElement('p'), {className: 'hint', textContent: kinds})
      );
      $('storeDeleteHint').textContent = data.cursorRunning
        ? '检测到 Grok Build 正在运行：请完全退出 Grok Build 后再删除（关闭窗口不算）。'
        : '已确认 Grok Build 未运行。';
      $('storeDeleteHint').className = data.cursorRunning ? 'hint store-danger-text' : 'hint';
    } catch (error) {
      $('storeDeleteSummary').textContent = `统计失败：${error.message}`;
    }
  }

  async function confirmStoreDelete() {
    const button = $('storeDeleteGo');
    button.disabled = true;
    button.textContent = '删除中…';
    try {
      const data = await api('/api/cursor-store/delete', {method: 'POST', body: {ids: storeDeleteIds, confirm: true}});
      $('storeDeleteDialog').close();
      storeSelected.clear();
      updateStoreSelection();
      storeScans.clear();
      notice(`已删除 ${numberText(data.deleted.ids.length)} 个会话（${numberText(data.deleted.totalRows)} 行 / ${bytes(data.deleted.totalBytes)}）。空间需执行「压缩」后释放。`, 'ok');
      await loadStore();
    } catch (error) {
      $('storeDeleteHint').textContent = error.message;
      $('storeDeleteHint').className = 'hint store-danger-text';
    } finally {
      button.textContent = '确认删除';
      storeDeleteReady();
    }
  }

  async function deleteFilteredStore() {
    try {
      const data = await api(`/api/cursor-store/sessions?${storeFilterParams(0, 100)}`);
      if (!data.supported) return;
      if (!data.total) {
        notice('当前筛选没有会话。', 'error');
        return;
      }
      if (data.total > 100) {
        notice(`当前筛选有 ${numberText(data.total)} 个会话，超过单次上限 100；请缩小筛选范围后再试。`, 'error');
        return;
      }
      openStoreDelete(data.sessions.map((session) => session.id), {mode: 'filtered'});
    } catch (error) {
      notice(`读取筛选结果失败：${error.message}`, 'error');
    }
  }

  async function openStoreVacuum() {
    const dialog = $('storeVacuumDialog');
    $('storeVacuumMeta').textContent = '';
    $('storeVacuumSummary').textContent = '正在读取空间信息…';
    $('storeVacuumCursor').checked = false;
    $('storeVacuumGo').disabled = true;
    $('storeVacuumResult').textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await api('/api/cursor-store/overview?probe=1');
      const store = data.store;
      if (!store.exists) {
        $('storeVacuumSummary').textContent = '未找到 Grok Build 数据库。';
        return;
      }
      const freelist = (store.page.freelistCount || 0) * (store.page.pageSize || 0);
      $('storeVacuumSummary').replaceChildren(spaceTable([
        ['数据库大小', bytes(store.file.size)],
        ['空闲页', `${numberText(store.page.freelistCount)} · 约 ${bytes(freelist)}`],
        ['WAL', bytes(store.file.wal)],
        ['预计需要临时空间', `约 ${bytes(store.file.size)}`],
        ['磁盘可用', store.free === null ? '未知' : bytes(store.free)],
        ['Grok Build 状态', data.cursorRunning ? '运行中：请先完全退出' : '未运行']
      ]));
      $('storeVacuumMeta').textContent = data.cursorRunning
        ? '检测到 Grok Build 正在运行，压缩会被拒绝'
        : 'VACUUM 会重写整个数据库';
      $('storeVacuumMeta').className = data.cursorRunning ? 'hint store-danger-text' : 'hint';
    } catch (error) {
      $('storeVacuumSummary').textContent = `读取失败：${error.message}`;
    }
  }

  async function confirmStoreVacuum() {
    const button = $('storeVacuumGo');
    button.disabled = true;
    button.textContent = '压缩中…';
    $('storeVacuumResult').textContent = '正在重写数据库，请勿启动 Grok Build…';
    try {
      const data = await api('/api/cursor-store/vacuum', {method: 'POST', body: {confirm: true}});
      $('storeVacuumResult').textContent = `完成：${bytes(data.vacuum.before)} → ${bytes(data.vacuum.after)}，释放 ${bytes(data.vacuum.saved)}（${Math.round(data.vacuum.elapsedMs / 1000)} 秒）`;
      storeScans.clear();
      notice(`压缩完成，释放 ${bytes(data.vacuum.saved)}。`, 'ok');
      await loadStore();
    } catch (error) {
      $('storeVacuumResult').textContent = `压缩失败：${error.message}`;
    } finally {
      button.textContent = '确认压缩';
      $('storeVacuumGo').disabled = !$('storeVacuumCursor').checked;
    }
  }

  async function openStoreSession(id) {
    storeDetail = {id, total: 0};
    const dialog = $('storeDetailDialog');
    if (!dialog.open) dialog.showModal();
    $('storeDetailTitle').textContent = '会话';
    $('storeDetailMeta').textContent = '读取中…';
    $('storeMessages').replaceChildren();
    storeChat = {messages: [], rendered: 0, id};
    const tools = $('storeShowTools').checked ? '&tools=1' : '';
    try {
      const data = await api(`/api/cursor-store/session?id=${encodeURIComponent(id)}&limit=${STORE_MESSAGE_CAP}${tools}`);
      renderStoreSession(data.session);
    } catch (error) {
      $('storeDetailMeta').textContent = `读取失败：${error.message}`;
    }
  }

  function renderStoreSession(session) {
    storeDetail = {id: session.id, total: session.listTotal};
    $('storeDetailTitle').textContent = session.name || `会话 ${session.id.slice(0, 8)}`;
    $('storeToolCount').textContent = session.toolCount ? `（${numberText(session.toolCount)}）` : '';
    const meta = [
      storeWorkspaceName(session.workspaceId),
      session.subagent ? '子代理' : '主会话',
      session.archived ? '已归档' : '',
      `消息 ${numberText(session.messageCount)} 条`,
      session.toolCount ? `工具 ${numberText(session.toolCount)} 条` : '',
      session.fragmentCount ? `分片 ${numberText(session.fragmentCount)}` : '',
      bytes(session.messageBytes + session.toolBytes),
      `创建于 ${timeText(session.createdAt)}`
    ].filter(Boolean);
    if (session.truncated) meta.push(`仅载入前 ${numberText(STORE_MESSAGE_CAP)} 条`);
    $('storeDetailMeta').textContent = meta.join(' · ');
    const list = document.createElement('div');
    list.className = 'chat-list';
    $('storeMessages').replaceChildren(list);
    $('storeMessages').scrollTop = 0;
    storeChat = {messages: session.messages || [], rendered: 0, id: session.id};
    appendChatMessages();
    fillChatViewport();
  }

  // Chat messages keep the Cursor layout: user text in a bubble, assistant
  // text plain. Tool steps collapse to one line (verb + target) and expand
  // into params/result on click, instead of a tall card per call.
  function chatMessageNode(message) {
    if (message.kind === 'tool') return chatToolNode(message);
    const wrap = document.createElement('div');
    wrap.className = `chat-msg ${message.type === 1 ? 'chat-msg-user' : 'chat-msg-assistant'}`;
    const head = document.createElement('div');
    head.className = 'chat-msg-head';
    const role = document.createElement('strong');
    role.textContent = message.type === 1 ? '你' : 'Grok Build';
    const stats = document.createElement('span');
    stats.className = 'hint';
    stats.textContent = [
      message.createdAt ? timeText(message.createdAt) : '',
      bytes(message.bytes),
      message.thinking ? `思考 ${message.thinking}` : ''
    ].filter(Boolean).join(' · ');
    head.append(role, stats);
    const body = document.createElement('div');
    body.className = 'chat-msg-body';
    body.textContent = message.preview || '（无文本内容）';
    wrap.append(head, body);
    if (message.truncated || !message.preview) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'ghost chat-more';
      more.textContent = '查看原文';
      more.addEventListener('click', () => loadStoreValue(message.key));
      wrap.append(more);
    }
    return wrap;
  }

  function chatToolNode(message) {
    const wrap = document.createElement('div');
    wrap.className = 'chat-tool';
    const row = document.createElement('div');
    row.className = 'chat-tool-row';
    row.tabIndex = 0;
    const verb = document.createElement('span');
    verb.className = 'chat-tool-verb';
    verb.textContent = message.verb || message.toolName || '工具';
    const target = document.createElement('span');
    target.className = 'chat-tool-target';
    target.textContent = message.target || '';
    target.title = message.target || message.toolName || '';
    const stats = document.createElement('span');
    stats.className = 'chat-tool-stats';
    stats.textContent = [
      message.createdAt ? timeText(message.createdAt) : '',
      bytes(message.bytes),
      message.toolStatus
    ].filter(Boolean).join(' · ');
    const caret = document.createElement('span');
    caret.className = 'chat-tool-caret';
    caret.textContent = '▸';
    row.append(verb, target, stats, caret);
    const detail = document.createElement('div');
    detail.className = 'chat-tool-detail';
    detail.hidden = true;
    const block = (label, text) => {
      if (!text) return null;
      const box = document.createElement('div');
      box.className = 'chat-tool-block';
      const head = document.createElement('span');
      head.textContent = label;
      const pre = document.createElement('pre');
      pre.textContent = text;
      box.append(head, pre);
      return box;
    };
    for (const child of [block('参数', message.paramsPreview), block('结果', message.resultPreview)]) {
      if (child) detail.append(child);
    }
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'ghost chat-more';
    more.textContent = '查看原文';
    more.addEventListener('click', (event) => {
      event.stopPropagation();
      loadStoreValue(message.key);
    });
    detail.append(more);
    const toggle = () => {
      detail.hidden = !detail.hidden;
      caret.textContent = detail.hidden ? '▸' : '▾';
    };
    row.addEventListener('click', toggle);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    wrap.append(row, detail);
    return wrap;
  }

  function appendChatMessages() {
    const list = document.querySelector('#storeMessages .chat-list');
    if (!list) return;
    const end = Math.min(storeChat.messages.length, storeChat.rendered + CHAT_CHUNK);
    const fragment = document.createDocumentFragment();
    for (let index = storeChat.rendered; index < end; index += 1) {
      fragment.append(chatMessageNode(storeChat.messages[index]));
    }
    list.append(fragment);
    storeChat.rendered = end;
  }

  // Fill the first screen without waiting for a scroll; short conversations
  // then reveal everything at once.
  function fillChatViewport() {
    const box = $('storeMessages');
    if (!box) return;
    if (storeChat.rendered < storeChat.messages.length && box.scrollHeight <= box.clientHeight + 48) {
      appendChatMessages();
      requestAnimationFrame(fillChatViewport);
    }
  }

  // Full bodies open in a modal: the list stays scannable and the dialog gets
  // the whole viewport for code-heavy payloads.
  async function loadStoreValue(key) {
    const dialog = $('storeValueDialog');
    $('storeDialogTitle').textContent = key.length > 90 ? `…${key.slice(-86)}` : key;
    $('storeDialogMeta').textContent = '读取中…';
    $('storeDialogBody').textContent = '';
    if (!dialog.open) dialog.showModal();
    try {
      const data = await api(`/api/cursor-store/value?key=${encodeURIComponent(key)}`);
      if (!data.value.found) {
        $('storeDialogMeta').textContent = '未找到';
        $('storeDialogBody').textContent = '该 key 不存在（已查 cursorDiskKV 与 ItemTable）。';
        return;
      }
      let text = data.value.text || '（空值）';
      if (text.length <= 65536) {
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* 非 JSON 原样展示 */ }
      }
      if (data.value.truncated) text += `\n\n…（已截断，原值 ${bytes(data.value.bytes)}）`;
      $('storeDialogBody').textContent = text;
      $('storeDialogMeta').textContent = `${bytes(data.value.bytes)} · ${data.value.table}`;
    } catch (error) {
      $('storeDialogMeta').textContent = '读取失败';
      $('storeDialogBody').textContent = error.message;
    }
  }

  async function loadStoreKeyValue() {
    const key = $('storeKey').value.trim();
    const box = $('storeKeyBody');
    box.hidden = false;
    if (!key) {
      box.textContent = '请输入 key。';
      return;
    }
    box.textContent = '读取中…';
    try {
      const data = await api(`/api/cursor-store/value?key=${encodeURIComponent(key)}`);
      if (!data.value.found) {
        box.textContent = '未找到该 key（先查 cursorDiskKV，再查 ItemTable）。';
        return;
      }
      let text = data.value.text || '（空值）';
      if (text.length <= 65536) {
        try { text = JSON.stringify(JSON.parse(text), null, 2); } catch { /* 非 JSON 原样展示 */ }
      }
      if (data.value.truncated) text += `\n\n…（已截断，原值 ${bytes(data.value.bytes)}）`;
      box.textContent = text;
    } catch (error) {
      box.textContent = `读取失败：${error.message}`;
    }
  }

  function renderDatabase(data) {
    dbData = data;
    const isLite = lastOverview?.runtime?.engineMode === 'lite';
    const liteCache = lastOverview?.runtime?.liteCache || null;
    const retention = lastOverview?.retention || null;
    const configuredMemoryLimit = lastOverview?.settings?.values?.memoryLimitMB || 512;
    const sessionsRetention = lastOverview?.settings?.values?.sessionsRetentionDays;
    if (isLite && !data.exists) {
      $('dbState').textContent = liteCache && Number.isFinite(liteCache.liveBytes)
        ? `内存 ${bytes(liteCache.liveBytes)} / ${configuredMemoryLimit} MB`
        : `内存 · 上限 ${configuredMemoryLimit} MB`;
      $('dbHint').textContent = liteCache?.overLimit
        ? '轻量模式运行中：活跃会话已超过所选内存上限，已保留活跃会话不中断对话。'
        : '轻量模式运行中：不写 bridge.db，按所选内存上限自动淘汰空闲会话。';
      $('dbSummary').replaceChildren(
        item('内存库活跃占用', liteCache && Number.isFinite(liteCache.liveBytes) ? bytes(liteCache.liveBytes) : '等待首轮统计', {mono: true, tone: liteCache?.overLimit ? 'warn' : ''}),
        item('内存库总占用', liteCache && Number.isFinite(liteCache.bytes) ? bytes(liteCache.bytes) : '—', {mono: true}),
        item('所选内存上限', `${configuredMemoryLimit} MB`, {mono: true}),
        item('上次淘汰会话 / 内容块', liteCache ? `${numberText(liteCache.evictedSessions)} / ${numberText(liteCache.evictedBlobs)}` : '—', {mono: true})
      );
      $('dbSummary').hidden = false;
      $('dbCategories').replaceChildren();
      $('dbConversations').hidden = true;
      $('dbDaysBox').hidden = true;
      $('cleanCallsHint').textContent = '轻量模式无需手动清理磁盘库';
      updateDbControls();
      return;
    }
    $('dbState').textContent = data.exists ? bytes(data.file.db) : '未创建';
    if (!data.exists) {
      $('dbHint').textContent = '数据库尚未创建；轻量模式下引擎不写 bridge.db，因此没有可清理的内容。';
      $('dbSummary').hidden = true;
      $('dbCategories').replaceChildren();
      $('dbConversations').hidden = true;
      $('dbDaysBox').hidden = true;
      $('cleanCallsHint').textContent = '暂无数据库文件';
      updateDbControls();
      return;
    }
    const overhead = Math.max(0, data.file.db - data.totals.bytes);
    const cacheWarning = sessionsRetention === 0 ? ' · 已设为不自动清理，缓存会持续增长' : '';
    const diskLimitText = retention?.diskLimitBytes ? bytes(retention.diskLimitBytes) : '1.0 GB';
    const lastPruneText = !retention
      ? '尚未运行'
      : (retention.error ? `失败 · ${shorten(retention.error)}` : `${timeText(retention.at)} · 会话 ${numberText(retention.sessions)} / 内容块 ${numberText(retention.blobsDeleted || 0)}`);
    $('dbHint').textContent = (data.deep
      ? '精确统计完成 · 表内数据按内容字节计算，索引与空闲页计入「索引与空闲」'
      : '快速统计完成 · 内容块体积未计入（点「精确统计」补齐），索引与空闲页计入「索引与空闲」') + cacheWarning;
    $('dbSummary').replaceChildren(
      item('数据库文件', bytes(data.file.db), {mono: true, title: prettyPath(data.path)}),
      item('恢复缓存上限', `${diskLimitText}${sessionsRetention === 0 ? '（已关闭自动清理）' : ''}`, {mono: true, tone: sessionsRetention === 0 ? 'warn' : ''}),
      item('上次自动清理', lastPruneText, {tone: retention?.error ? 'warn' : ''}),
      item('WAL / SHM', `${bytes(data.file.wal)} / ${bytes(data.file.shm)}`, {mono: true}),
      item('表内数据', bytes(data.totals.bytes), {mono: true}),
      // Without the blob body sizes the remainder is not index/free space:
      // most of it is content the fast pass deliberately skipped.
      item('索引与空闲', data.deep ? `约 ${bytes(overhead)}` : '— · 需精确统计', {mono: true}),
      item('总行数', numberText(data.totals.rows), {mono: true}),
      item('空闲页', numberText(data.page?.freelistCount), {mono: true}),
      item('页大小', data.page?.pageSize ? `${numberText(data.page.pageSize)} B` : '—', {mono: true}),
      item('最近写入', timeText(data.file.updated))
    );
    $('dbSummary').hidden = false;

    const categories = document.createElement('div');
    categories.className = 'db-categories';
    for (const category of data.categories || []) {
      if (!category.tables.length) continue;
      const box = document.createElement('div');
      box.className = 'db-cat';
      const head = document.createElement('div');
      head.className = 'db-cat-head';
      const title = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = category.label;
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = category.hint;
      title.append(name, hint);
      const total = document.createElement('span');
      total.className = 'db-cat-total';
      total.textContent = `${category.measured ? bytes(category.bytes) : '—'} · ${numberText(category.rows)} 行`;
      head.append(title, total);
      box.append(head, dbTable(['表', '行数', '数据体积'], category.tables.map((table) => [
        {text: table.label, title: table.name},
        numberText(table.rows),
        table.measured ? bytes(table.bytes) : '—'
      ])));
      categories.append(box);
    }
    $('dbCategories').replaceChildren(categories);

    const conversations = data.conversations || [];
    $('dbConversations').hidden = !conversations.length;
    if (conversations.length) {
      $('dbConvHint').textContent = `最近 ${conversations.length} 个会话，按更新时间排序`;
      $('dbConvBody').replaceChildren(dbTable(['会话', '更新时间', '消息', '数据体积'], conversations.map((conversation) => [
        {text: conversation.id.slice(0, 8), title: conversation.id, mono: true},
        timeText(conversation.updated),
        numberText(conversation.messages),
        bytes(conversation.bytes)
      ])));
    }

    const days = data.days || [];
    $('dbDaysBox').hidden = !days.length;
    if (days.length) {
      $('dbDaysBody').replaceChildren(dbTable(['日期', '消息数', '数据体积'], days.map((day) => [
        {text: day.day, mono: true},
        numberText(day.count),
        bytes(day.bytes)
      ])));
    }

    const rows = new Map();
    for (const category of data.categories || []) {
      for (const table of category.tables) rows.set(table.name, table);
    }
    const calls = rows.get('llm_calls')?.rows || 0;
    const traces = rows.get('cursor_run_traces')?.rows || 0;
    $('cleanCallsHint').textContent = `模型调用 ${numberText(calls)} 条 · 请求追踪 ${numberText(traces)} 条`;
    updateDbControls();
  }

  async function loadDatabase({force = false, quiet = false, deep = false} = {}) {
    if (dbLoading) return;
    dbLoading = true;
    $('dbState').textContent = deep ? '精确统计中…' : '统计中…';
    if (!quiet) $('dbHint').textContent = deep
      ? '正在扫描全部内容块体积（数据库越大耗时越久）…'
      : '正在快速统计（内容块体积未计入）…';
    updateDbControls();
    try {
      const params = new URLSearchParams();
      if (force) params.set('refresh', '1');
      if (deep) params.set('deep', '1');
      const query = params.toString();
      const data = await api(`/api/database${query ? `?${query}` : ''}`);
      renderDatabase(data.database);
    } catch (error) {
      $('dbState').textContent = '统计失败';
      $('dbHint').textContent = `统计失败：${error.message}`;
      if (!quiet) notice(`数据库统计失败：${error.message}`, 'error');
    } finally {
      dbLoading = false;
      updateDbControls();
    }
  }

  const CACHE_ATTRIBUTION_TEXT = {
    sanitized: '用量被本地清洗',
    no_cache_hit: 'Anthropic 未命中缓存',
    gateway_omitted_cache_details: '网关未返回缓存字段'
  };

  function renderCalls(data) {
    callsData = data;
    const calls = data.calls || [];
    const cache = data.cache || {};
    $('callsState').textContent = calls.length ? `${numberText(calls.length)} 条` : '无调用';
    $('callsSummary').textContent = cache.exists
      ? `近 24 小时：输入 ${numberText(cache.inputTokens || 0)} · 缓存读 ${numberText(cache.cacheReadTokens || 0)} · 缓存写 ${numberText(cache.cacheWriteTokens || 0)} · 命中率 ${cache.promptTokens ? `${((cache.hitRate || 0) * 100).toFixed(1)}%` : '—'} · 前缀断裂 ${numberText(cache.prefixBreaks || 0)}${cache.untrustedCalls ? ` · 用量不可信 ${numberText(cache.untrustedCalls)} 次（未计入命中率）` : ''}${cache.usageUnreliable ? ' · ⚠ 该网关用量上报不可靠' : ''}`
      : '轻量模式无磁盘调用记录';
    if (!calls.length) {
      const empty = document.createElement('p');
      empty.className = 'hint';
      empty.textContent = cache.exists ? '最近没有调用记录。' : '轻量模式：调用记录不落盘。';
      $('callsBody').replaceChildren(empty);
      return;
    }
    const rows = calls.map((call) => {
      const badges = [];
      if (call.sanitizedUsage) badges.push('已清洗');
      if (call.cacheAttribution) badges.push(CACHE_ATTRIBUTION_TEXT[call.cacheAttribution] || call.cacheAttribution);
      return [
        timeText(call.created),
        {text: call.model || '—', title: call.id, mono: true},
        call.status + (call.error ? ` · ${call.error}` : ''),
        numberText(call.inputTokens),
        numberText(call.cacheReadTokens),
        numberText(call.cacheWriteTokens),
        badges.length ? {text: badges.join(' · '), tone: call.sanitizedUsage ? 'warn' : ''} : '—'
      ];
    });
    $('callsBody').replaceChildren(dbTable(['时间', '模型', '状态', '输入', '缓存读', '缓存写', '归因'], rows));
  }

  async function loadCalls() {
    if (callsLoading) return;
    callsLoading = true;
    $('callsState').textContent = '读取中…';
    try {
      const data = await api('/api/calls?limit=50');
      renderCalls(data);
    } catch (error) {
      $('callsState').textContent = '读取失败';
      $('callsSummary').textContent = `读取失败：${error.message}`;
    } finally {
      callsLoading = false;
    }
  }

  function cleanupPlan(scope) {
    const days = Number($('cleanDays').value) || 3;
    const vacuum = scope === 'vacuum' || $('dbVacuum').checked;
    const backup = scope !== 'vacuum' && $('dbBackup').checked;
    const rows = new Map();
    for (const category of dbData?.categories || []) {
      for (const table of category.tables) rows.set(table.name, table);
    }
    const calls = rows.get('llm_calls')?.rows || 0;
    const traces = rows.get('cursor_run_traces')?.rows || 0;
    const conversations = rows.get('conversations')?.rows || 0;
    let text = '';
    if (scope === 'traces') {
      text = `将删除 ${numberText(calls)} 条模型调用日志与 ${numberText(traces)} 条请求追踪记录。`;
    } else if (scope === 'sessions') {
      text = `将删除 ${days} 天前未更新的会话及其消息、检查点、运行和工具调用记录；blob 内容会保留。`;
    } else if (scope === 'vacuum') {
      text = '不删除数据，仅执行 VACUUM 压缩数据库并回收空闲页。';
    } else {
      text = `将删除 ${numberText(conversations)} 个会话及其全部消息、检查点、运行记录、调用日志与 blob 内容。模型配置与服务设置保留，此操作不可撤销。`;
    }
    const running = lastOverview?.engine?.alive || lastOverview?.supervisor?.alive;
    if (running) text += ' 清理前会短暂暂停桥接，完成后自动重启，当前对话可能中断一次。';
    if (vacuum) {
      text += ' 将执行 VACUUM 回收磁盘空间。';
    } else {
      text += ' 未勾选压缩：删除后的空间会被后续写入复用，文件不会立即缩小。';
    }
    if (backup) {
      text += ' 清理前会生成数据库快照备份到 data/backups，保留最近 3 份。';
    }
    return {scope, days, vacuum, backup, text};
  }

  function refreshCleanupPlan() {
    if (!pendingClean || cleaning || cleanupJob) return;
    const scope = pendingClean.scope;
    const typed = $('dbConfirmType').value;
    pendingClean = cleanupPlan(scope);
    $('dbConfirmText').textContent = pendingClean.text;
    $('dbConfirmType').value = typed;
    updateDbControls();
  }

  function showCleanupConfirm(scope) {
    if (!dbData?.exists || cleaning || cleanupJob) return;
    // Destructive session resets are backed up by default; diagnostics cleanup
    // can be the largest (and least valuable) copy, so it stays opt-in.
    $('dbBackup').checked = scope === 'sessions' || scope === 'all';
    pendingClean = cleanupPlan(scope);
    $('dbConfirmText').textContent = pendingClean.text;
    $('dbConfirmTypeWrap').hidden = scope !== 'all';
    $('dbConfirmType').value = '';
    $('dbConfirmHint').textContent = '';
    $('dbConfirm').hidden = false;
    updateDbControls();
  }

  // The worker's final state becomes one sentence; both the live dialog and a
  // page reloaded after the job finished share this formatting.
  function cleanupResultText(status) {
    if (!status?.ok) return `清理失败：${status?.error || '未知错误'}`;
    const cleanup = status.result?.cleanup;
    if (!cleanup) return '清理完成。';
    const released = cleanup.reclaimed > 0 ? `，释放 ${bytes(cleanup.reclaimed)}` : '';
    const backedUp = cleanup.backup
      ? `，已备份 ${bytes(cleanup.backup.size)} 到 ${shorten(prettyPath(cleanup.backup.file))}`
      : '';
    const check = cleanup.check && cleanup.check !== 'ok' ? `；数据库检查：${cleanup.check}` : '';
    if (status.result?.restart && !status.result.restart.ok) {
      return `数据库已清理（${bytes(cleanup.before.total)} → ${bytes(cleanup.after.total)}${released}${backedUp}），但桥接重启失败：${status.result.restart.error || '未知错误'}${check}`;
    }
    const restarted = status.result?.restart?.ok ? '，桥接已重启' : '';
    return `清理完成：${bytes(cleanup.before.total)} → ${bytes(cleanup.after.total)}${released}${restarted}${backedUp}${check}。`;
  }

  // The Magpie page runs in a sandboxed frame where sessionStorage access can
  // throw. An in-page key is therefore the primary dedupe: without it the
  // five-second status poll would repeat the same result forever.
  let cleanupReportedKey = '';

  function cleanupResultKey(status) {
    return `${status.startedAt}|${status.finishedAt}`;
  }

  function markCleanupSeen(status) {
    cleanupReportedKey = cleanupResultKey(status);
    // Storage is only a cross-reload bonus; it must never be the sole record.
    try { sessionStorage.setItem(CLEANUP_SEEN, cleanupReportedKey); } catch { /* sandboxed frame */ }
  }

  function cleanupAlreadyReported(status) {
    const key = cleanupResultKey(status);
    if (cleanupReportedKey === key) return true;
    try { return sessionStorage.getItem(CLEANUP_SEEN) === key; } catch { return false; }
  }

  function finishCleanupJob(status) {
    cleanupJob = null;
    markCleanupSeen(status);
    const text = cleanupResultText(status);
    notice(text, status.ok ? 'ok' : 'error');
    $('dbConfirmHint').textContent = text;
    if (status.ok) {
      pendingClean = null;
      $('dbConfirm').hidden = true;
      loadDatabase({force: true, quiet: true});
    }
    cleaning = false;
    setBusy(!!busy);
  }

  // Runs on every status poll. The worker survives a Magpie restart, so a
  // reloaded page also picks the result up once and reports it. Only fresh
  // results are announced: an old status file must not pop a toast on every
  // console open.
  function maybeReportCleanup(data) {
    const status = data.cleanup;
    if (!cleanupJob) {
      if (!status?.finishedAt) return;
      const finished = Date.parse(status.finishedAt) || 0;
      if (!finished || Date.now() - finished > 10 * 60 * 1000) return;
      if (cleanupAlreadyReported(status)) return;
      markCleanupSeen(status);
      notice(cleanupResultText(status), status.ok ? 'ok' : 'error');
      return;
    }
    if (!status) {
      // The worker never published its status (or the file was lost).
      if (Date.now() - cleanupJob.startedAt > 15000) {
        finishCleanupJob({
          ok: false,
          startedAt: new Date(cleanupJob.startedAt).toISOString(),
          finishedAt: new Date().toISOString(),
          error: '未收到清理进度，请刷新状态后查看数据库统计'
        });
      }
      return;
    }
    const statusStarted = Date.parse(status.startedAt) || 0;
    // A result from an earlier run must not be mistaken for this job.
    if (statusStarted && statusStarted < cleanupJob.startedAt - 5000) return;
    if (!status.finishedAt) {
      $('dbConfirmHint').textContent = `${cleanupPhaseText(status.phase)}（已耗时 ${cleanupElapsed(statusStarted || cleanupJob.startedAt)}）…`;
      return;
    }
    finishCleanupJob(status);
  }

  async function executeCleanup() {
    const plan = pendingClean;
    if (!plan || cleaning || cleanupJob) return;
    if (plan.scope === 'all' && $('dbConfirmType').value.trim() !== '清空全部') return;
    cleaning = true;
    busy = '数据库清理';
    cleanupJob = {startedAt: Date.now(), scope: plan.scope};
    setBusy(true);
    $('dbConfirmHint').textContent = `${cleanupPhaseText('starting')}（已耗时 0 秒）…`;
    notice('');
    try {
      const result = await api('/api/database/cleanup', {
        method: 'POST',
        body: {scope: plan.scope, olderThanDays: plan.days, vacuum: plan.vacuum, backup: plan.backup, confirm: true}
      });
      // The server answers 202 immediately: the job runs in a detached worker
      // so a Magpie restart cannot kill it. Progress arrives via /api/status.
      if (result?.accepted) {
        $('dbConfirmHint').textContent = '清理已在后台开始，可以继续使用其他功能；完成后会自动恢复…';
        loadStatus({quiet: true});
      }
    } catch (error) {
      const lock = error.code === 'busy' ? error.payload?.busy : null;
      if (lock?.label === '数据库清理') {
        // Another panel already started it; adopt that job instead of failing.
        cleanupJob = {startedAt: Date.parse(lock.startedAt) || Date.now(), scope: plan.scope, adopted: true};
        serverBusy = lock;
        $('dbConfirmHint').textContent = '清理已在后台进行，完成后会自动恢复…';
        notice('清理已在后台进行，请稍候；完成后会自动重启桥接。', 'warning');
        setBusy(!!busy);
        return;
      }
      cleanupJob = null;
      $('dbConfirmHint').textContent = `清理失败：${error.message}`;
      notice(`清理失败：${error.message}`, 'error');
    } finally {
      cleaning = false;
      busy = null;
      setBusy(false);
    }
  }

  // Grok reads Magpie through a custom model endpoint in ~/.grok/config.toml,
  // not through the bridge proxy: once a [model.*] table exists grok stops
  // fetching its official catalogue. The panel only manages that marked block.
  async function loadGrokCli({force = false} = {}) {
    if (grokCli.loading) return;
    if (!force && grokCli.data && Date.now() - grokCli.at < 15000) return renderGrokCli(grokCli.data);
    grokCli.loading = true;
    try {
      const data = await api('/api/grok-cli');
      grokCli = {at: Date.now(), data: data.grok, loading: false};
      renderGrokCli(data.grok);
    } catch (error) {
      grokCli.loading = false;
      $('grokCliState').textContent = '读取失败';
      notice(`读取 Grok CLI 状态失败：${error.message}`, 'error');
    }
  }

  function grokView(grok) {
    if (!grok?.installed) return {text: '未检测到 grok 命令', tone: 'warn'};
    if (grok.injected && grok.stale) return {text: '已接管 · 模型目录待同步', tone: 'warn'};
    if (grok.injected) return {text: `已接管 · ${grok.modelCount} 个模型`, tone: 'ok'};
    return {text: '未接管 · 官方模型', tone: ''};
  }

  let grokCommandText = '';
  function renderGrokCli(grok) {
    const view = grokView(grok);
    const first = grok.models?.[0] || '';
    $('grokCliSummary').replaceChildren(
      statusItem('Grok CLI', grok.version || (grok.installed ? '已安装' : '未检测到'), {
        tone: grok.installed ? 'ok' : 'warn',
        tip: grok.executable ? `可执行文件：${prettyPath(grok.executable)}` : '未在 PATH 或 ~/.grok/bin 中找到 grok 命令；安装 Grok Build 后展开本卡片重试。'
      }),
      statusItem('接管状态', view.text, {
        tone: view.tone,
        tip: '接管后 grok 菜单显示 Magpie 模型（~/.grok/config.toml 的托管块）。Grok 2.0.9 在存在自定义模型时不再请求官方目录，官方 grok-4.7 不进菜单，但可用 grok -m grok-4.7 或 /model grok-4.7 选择。桥接断开或点「恢复官方配置」时整块移除，块外配置不受影响。'
      }),
      statusItem('默认模型', first || '—', {
        mono: true,
        tip: first ? `新会话默认模型；等价命令：grok -m ${first}` : '尚未写入 Magpie 模型端点。'
      }),
      statusItem('配置文件', grok.configPath ? shorten(prettyPath(grok.configPath), 44) : '—', {
        mono: true,
        tip: [prettyPath(grok.configPath), '只修改 # >>> magpie-bridge >>> 标记块；桥接断开或恢复官方配置时整块移除。',
          grok.stale ? '模型目录与 Magpie 当前目录不一致，后台连接恢复后会自动更新。' : ''].filter(Boolean).join('\n')
      })
    );
    $('grokCliState').textContent = !grok.installed ? '未检测到' : (grok.injected ? '已接管' : '可接管');
    $('grokCliInstall').disabled = !grok.installed || grok.injected;
    $('grokCliRemove').disabled = !grok.injected;
    $('grokCliCopy').disabled = !grok.installed;
    grokCommandText = grok.installed ? (grok.injected && first ? `grok -m ${first}` : 'grok') : '';
    const takeover = $('grokTakeover');
    takeover.value = grok.takeover === 'off' ? 'off' : (grok.takeover === 'on' ? 'on' : (grok.injected ? 'on' : 'off'));
    takeover.disabled = !grok.installed;
    takeover.title = prettyPath(grok.configPath || '');
  }

  async function changeGrokCli(action) {
    const labels = {install: '已接管 Grok CLI', remove: '已恢复 grok 官方配置'};
    try {
      const data = await api('/api/grok-cli', {method: 'POST', body: {action}});
      notice(`${labels[action] || '操作完成'}${data.path ? `：${prettyPath(data.path)}` : ''}`, 'ok');
      await loadGrokCli({force: true});
    } catch (error) {
      notice(`操作失败：${error.message}`, 'error');
    }
  }

  async function toggleGrokTakeover() {
    const select = $('grokTakeover');
    const enable = select.value === 'on';
    select.disabled = true;
    try {
      await api('/api/grok-cli', {method: 'POST', body: {action: enable ? 'install' : 'remove'}});
      notice(enable ? '已接管 Grok CLI：重新打开 grok 即可看到 Magpie 模型' : '已恢复 grok 官方配置', 'ok');
      await loadGrokCli({force: true});
    } catch (error) {
      notice(`切换 Grok CLI 接管失败：${error.message}`, 'error');
      await loadGrokCli({force: true});
    }
  }

  async function copyGrokCli() {
    const text = grokCommandText;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notice('启动命令已复制', 'ok');
    } catch {
      notice('复制失败，请手动选择命令行文本', 'error');
    }
  }

  // cursor-agent speaks the same protocol as the IDE but ignores settings.json;
  // the console only manages the small wrapper that injects HTTPS_PROXY.
  async function loadAgentCli({force = false} = {}) {
    if (agentCli.loading) return;
    if (!force && agentCli.data && Date.now() - agentCli.at < 15000) return renderAgentCli(agentCli.data, agentCli.orca, agentCli.agentsWindow);
    agentCli.loading = true;
    try {
      const data = await api('/api/cursor-agent');
      agentCli = {at: Date.now(), data: data.agent, orca: data.orca, agentsWindow: data.agentsWindow, loading: false};
      renderAgentCli(data.agent, data.orca, data.agentsWindow);
    } catch (error) {
      agentCli.loading = false;
      $('agentCliState').textContent = '读取失败';
      notice(`读取 Cursor CLI 状态失败：${error.message}`, 'error');
    }
  }

  // The switch reflects intent (bridge-settings.json), while injected/running
  // describe the file Orca will read next. Showing both keeps "saved but
  // waiting for Orca to exit" from looking like a failed switch.
  function orcaView(orca, entry) {
    if (!orca.installed) return {text: '未检测到 Orca', tone: 'warn'};
    if (orca.foreignOverride) return {text: '已有自定义命令', tone: 'warn'};
    const wanted = orca.takeover !== 'off';
    if (orca.injected) {
      if (!orca.wrapperInstalled) return {text: '已接管 · 包装器缺失', tone: 'warn'};
      // The file still carries the override while the saved intent is off:
      // either Orca is open (it rewrites the file on exit) or the supervisor
      // has not run yet. Both are "pending", not "failed".
      if (!wanted) return {text: orca.running ? '已接管 · 退出后取消' : '已接管 · 待取消', tone: 'warn'};
      return {text: '已接管', tone: 'ok'};
    }
    if (!orca.wrapperInstalled) return {text: wanted ? '未安装包装器' : '已关闭', tone: wanted ? 'warn' : ''};
    if (orca.running) return {text: wanted ? '等待 Orca 退出后接管' : '已关闭', tone: wanted ? 'warn' : ''};
    if (wanted) return {text: entry?.installed ? '入口已接管 · 配置待写入' : '未接管', tone: entry?.installed ? 'ok' : 'warn'};
    return {text: entry?.installed ? '已关闭 · 官方入口仍接管' : '已关闭', tone: entry?.installed ? 'warn' : ''};
  }

  // The daemon is the only Grok Build process that ignores settings.json, so
  // the console reports what it observes on the live process instead of what
  // the bridge intended to configure. Windows has a process-level launch
  // entry instead of a shell hook; both speak the same `entry` shape here.
  function agentsWindowView(entry, state) {
    const windows = entry?.kind === 'windows-launch';
    if (!entry?.supported) return {text: '当前平台不支持', tone: 'warn', title: '仅支持 macOS / Linux 的 zsh / bash'};
    if (!entry.installed) {
      return {
        text: windows ? '启动入口未安装 · 需修复' : '未注入 · 需修复',
        tone: 'warn',
        title: windows
          ? '点「安装/修复 Windows 启动入口」；完全退出 Grok Build 后从开始菜单该入口启动'
          : '升级插件不会重跑 setup；点「重新注入 Agents Window 环境」后完全退出并重开 Grok Build'
      };
    }
    if (!state || !state.supported) {
      return {text: windows ? '已安装 · 无法检测 daemon' : '已注入 · 无法检测 daemon', tone: '', title: prettyPath(entry.launcher || entry.path || '')};
    }
    const cache = state.statsig ? `Statsig：${prettyPath(state.statsig.file)} → local_loop=${state.statsig.localLoop}` : '未找到 Statsig 缓存';
    const pid = state.pid ? `grok-agents PID ${state.pid}` : '';
    const allUsers = windows && state.entry?.allUsers?.length
      ? `；检测到全用户开始菜单入口（${state.entry.allUsers.map((item) => prettyPath(item.path)).join('、')}），无管理员权限无法接管`
      : '';
    switch (state.health) {
      case 'daemon-stopped':
        return {text: windows ? '已安装 · 等待 Agents Window' : '已注入 · 等待 Agents Window', tone: 'ok', title: windows
          ? `尚未观测到 Grok Build 到桥接端口的连接；打开 Agents Window 并发起一次对话后自动检测。${cache}${allUsers}`
          : `grok-agents 未运行；打开 Agents Window 后自动检测。${cache}${allUsers}`};
      case 'local-loop-cached':
        return {text: 'local-loop 缓存未修复 · 需修复', tone: 'warn', title: `daemon 尚未运行，但 Statsig 缓存仍为 true；点「修复 local-loop」后完全退出并重开 Grok Build。${cache}`};
      case 'entry-missing':
        return {text: '启动入口未安装 · 需修复', tone: 'warn', title: '点「安装/修复 Windows 启动入口」后完全退出 Grok Build，从开始菜单该入口启动'};
      case 'proxy-missing':
        return {text: 'daemon 未走代理', tone: 'warn', title: `${pid} 的环境没有 HTTPS_PROXY；完全退出（Cmd+Q）并重开 Grok Build，仅关闭窗口不够`};
      case 'local-loop-on':
        return {text: 'local-loop 未关闭 · 需修复', tone: 'warn', title: `${pid} 启动参数含 --local-loop；点「修复 local-loop」后完全退出并重开 Grok Build`};
      case 'connection-unverified': {
        const hint = windows
          ? `已安装启动入口，但当前没有观测到 Grok Build 到桥接端口的连接。请完全退出 Grok Build 后从该入口启动；若已启动，打开 Agents Window 并发起一次对话后再看。${cache}${allUsers}`
          : `${pid} 当前未见桥接连接；若模型仍不可用，重新注入并完全退出重开 Grok Build。${cache}`;
        return {text: windows ? '已安装 · 未见桥接连接' : '已注入 · 未见代理连接', tone: '', title: hint};
      }
      case 'ok': {
        // Direct 443 sockets are normal: only the Cursor API domains are
        // MITM'd, so this is a hint, not a failure. It matters when the model
        // request never reached the proxy while other traffic kept flowing.
        const quiet = state.connections && state.connections.viaProxy === 0 && state.connections.direct > 0;
        return quiet
          ? {text: windows ? '已安装 · 未见代理连接' : '已注入 · 未见代理连接', tone: '', title: `${pid} 当前有 ${state.connections.direct} 条直连、未见桥接连接；若模型仍不可用，完全退出后从 Windows 启动入口重开。${cache}${allUsers}`}
          : {text: `已生效${state.pid ? ` · ${state.pid}` : ''}`, tone: 'ok', title: `${pid ? `${pid} ` : ''}已通过桥接代理；${cache}${allUsers}`};
      }
      default:
        return {text: '状态未知', tone: '', title: `${cache}${allUsers}`};
    }
  }

  let agentCommandText = '';
  function renderAgentCli(agent, orca = {}, agentsWindow = null) {
    const compat = agent.compatibility || {};
    const hook = agent.shellHook || {};
    const envHook = agent.envHook || {};
    const windowsLaunch = agent.windowsLaunch || {};
    // Windows has no shell rc hook; its process-level launch entry fills the
    // same role in the status row and the repair button.
    const windowEntry = windowsLaunch.supported ? windowsLaunch : envHook;
    const windowView = agentsWindowView(windowEntry, agentsWindow);
    const orcaState = orcaView(orca, agent.entry);
    const versionText = agent.version
      ? `${agent.version}${compat.tested ? ' · 已实测' : ' · 未验证'}`
      : '未检测到';
    $('agentCliSummary').replaceChildren(
      statusItem('Cursor CLI', versionText, {
        tone: compat.tested ? 'ok' : 'warn',
        tip: compat.hint || (agent.executable ? `可执行文件：${prettyPath(agent.executable)}` : '未检测到 cursor-agent；请先安装或确保它在 PATH 中。')
      }),
      statusItem('代理端口', agent.proxy || '未连接', {
        mono: true,
        tone: agent.proxy ? 'ok' : 'warn',
        tip: `环境文件：${prettyPath(agent.envFile)}\n${agent.envReady ? '已写入代理与证书路径' : '未写入（桥接未运行）'}；包装器在文件缺失时自动退回直连。`
      }),
      statusItem('包装器', agent.wrapperInstalled ? `已安装${agent.wrapperOnPath ? '' : ' · 不在 PATH'}` : '未安装', {
        tone: agent.wrapperInstalled && agent.wrapperOnPath ? 'ok' : 'warn',
        tip: `${prettyPath(agent.wrapperFile || '')}\n安装后可用 cursor-agent-bridge 启动；官方二进制不被修改。`
      }),
      statusItem('直接接管', hook.supported ? (hook.installed ? '已启用' : '未启用') : '当前平台不支持', {
        tone: hook.installed ? 'ok' : (hook.supported ? '' : 'warn'),
        tip: hook.supported
          ? `${prettyPath(hook.path || '')}\n在 rc 文件写入带标记的 shell 函数，直接输入 cursor-agent 即走桥接；关闭只移除该标记块。Windows 请使用 cursor-agent-bridge。`
          : '当前平台不支持函数式接管；Windows 请使用 cursor-agent-bridge。'
      }),
      // The engine that serves cursor-agent merges the official catalogue when
      // this switch is on, so the CLI sees both official and Magpie models.
      statusItem('官方模型', lastOverview?.settings?.values?.showOfficialModels ? '官方 + Magpie' : '仅 Magpie', {
        tone: lastOverview?.settings?.values?.showOfficialModels ? 'ok' : '',
        tip: '由设置区「显示 Grok Build 官方模型」控制：开启后 cursor-agent 与 IDE 共用官方 + Magpie 合并目录；三态接管里的「官方 + Magpie」会一并打开。'
      }),
      statusItem('官方入口', !agent.entry?.entryPresent
        ? '未检测到'
        : (agent.entry.installed ? '已接管' : '未接管'), {
        tone: agent.entry?.installed ? 'ok' : 'warn',
        tip: `${prettyPath(agent.entry?.entry || '')}\n把 ~/.local/bin/cursor-agent 换成包装器（官方备份为 cursor-agent-official），覆盖 Orca 聊天等直接调用；CLI 自更新重建入口后点「接管官方入口」修复。`
      }),
      statusItem('Agents Window', windowView.text, {tone: windowView.tone, tip: windowView.title}),
      statusItem('Orca 聊天', orcaState.text, {
        tone: orcaState.tone,
        tip: `${prettyPath(orca.path || '')}\nOrca 会缓存旧模型目录，接管后若仍显示官方模型，重启一次 Orca 即可。`
      })
    );
    $('agentCliSummary').hidden = false;
    $('agentCliState').textContent = agent.wrapperInstalled || hook.installed ? '已启用' : (agent.installed ? '可启用' : '未检测到');
    $('agentCliInstall').disabled = !agent.installed;
    $('agentCliRemove').disabled = !agent.wrapperInstalled;
    $('agentCliEnvInstall').disabled = !windowEntry.supported;
    $('agentCliEnvInstall').textContent = windowEntry.kind === 'windows-launch'
      ? '安装/修复 Windows 启动入口'
      : '重新注入 Agents Window 环境';
    const windowsEntryRemove = $('agentCliWindowsEntryRemove');
    if (windowsEntryRemove) {
      windowsEntryRemove.hidden = !windowsLaunch.supported;
      windowsEntryRemove.disabled = !windowsLaunch.installed;
    }
    // The override is only useful when the daemon (or its cache) still says
    // local-loop; offering it in the healthy state would invite pointless edits.
    // The Windows workbench cache is owned by the host and has no override
    // file, so the repair stays disabled there.
    const localLoopRepairable = agentsWindow?.statsig?.repairable !== false;
    $('agentCliLocalLoopFix').disabled = !(localLoopRepairable
      && (agentsWindow?.statsig?.localLoop === true
        || ['local-loop-on', 'local-loop-cached'].includes(agentsWindow?.health)));
    $('agentCliLocalLoopFix').title = localLoopRepairable
      ? ''
      : '当前 Statsig 缓存由 Windows 主机维护，桥接无法写入覆盖；请更新 Grok Build 或等待其自行刷新';
    $('agentCliEntryInstall').disabled = !agent.entry?.supported || !agent.entry?.entryPresent || agent.entry?.installed;
    $('agentCliEntryRemove').disabled = !agent.entry?.installed;
    // Both buttons reflect the saved intent, not the file's momentary state:
    // an Orca that is still running leaves the switch "on" with a pending
    // write, so the buttons stay usable while the file catches up.
    const orcaWanted = orca.takeover !== 'off';
    $('agentCliOrcaInstall').disabled = !orca.installed || orca.foreignOverride || orcaWanted;
    $('agentCliOrcaRemove').disabled = !orca.installed || orca.foreignOverride || !orcaWanted;
    $('agentCliCopy').disabled = !agent.command;
    // The primary switch lives in the editable settings card; this keeps its
    // value in sync with the rc file the server actually sees. The third state
    // pairs the takeover with the official-model merge, so one choice covers
    // both settings the Cursor CLI needs for "official + Magpie".
    const takeover = $('agentTakeover');
    const officialModels = lastOverview?.settings?.values?.showOfficialModels === true;
    takeover.value = !hook.installed ? 'off' : (officialModels ? 'both' : 'magpie');
    takeover.disabled = !hook.supported;
    takeover.title = hook.supported ? prettyPath(hook.path || '') : '当前平台不支持，请使用 cursor-agent-bridge';
    agentCommandText = agent.wrapperInstalled
      ? `${agent.command} --list-models`
      : (agent.oneShot ? `${agent.oneShot} --list-models` : '');
  }

  // Remote-SSH hosts for the standalone Agents Window. The supervisor owns the
  // ssh tunnel and remote profile sync; this panel only lists hosts and saves
  // intent / one-shot resync requests.
  function remoteSshHostView(host) {
    const state = host.state || null;
    if (!host.enabled) {
      if (state?.cleanupError) return {text: `已停用 · 清理远端失败：${state.cleanupError}`, tone: 'warn'};
      return {text: '未启用', tone: ''};
    }
    if (!state) return {text: '等待后台应用（数秒内开始配置）', tone: ''};
    const parts = [];
    let tone = 'ok';
    switch (state.status) {
      case 'running':
        parts.push(state.pid ? `隧道运行中 · PID ${state.pid}` : '隧道运行中');
        break;
      case 'starting':
        parts.push('正在连接远端隧道');
        tone = '';
        break;
      case 'waiting':
        parts.push('等待桥接连接');
        tone = '';
        break;
      case 'error':
        parts.push(`隧道失败：${state.tunnelError || '未知错误'}`);
        tone = 'warn';
        break;
      default:
        parts.push('隧道未运行');
        tone = '';
        break;
    }
    if (state.syncStatus === 'ok') parts.push('远端环境已同步');
    else if (state.syncStatus === 'running') {
      parts.push('正在同步远端环境');
      if (tone === 'ok') tone = '';
    } else if (state.syncStatus === 'error') {
      parts.push(`远端同步失败：${state.syncError || '未知错误'}`);
      tone = 'warn';
    } else {
      parts.push('等待同步远端环境');
      if (tone === 'ok') tone = '';
    }
    if (state.cleanupError) {
      parts.push(`清理失败：${state.cleanupError}`);
      tone = 'warn';
    }
    return {text: parts.join(' · '), tone};
  }

  function remoteSshSourceLabel(host) {
    const labels = [];
    if (host.sources?.includes('ssh-config')) labels.push('SSH 配置');
    if (host.sources?.includes('molten')) labels.push('Agents Window');
    if (host.missing) labels.push('未在当前 SSH 配置中发现');
    return labels.join(' / ');
  }

  function renderRemoteSsh(data) {
    const settings = data.settings || {hosts: [], port: 18672};
    const hosts = data.hosts || [];
    const enabled = hosts.filter((host) => host.enabled);
    const running = enabled.filter((host) => host.state?.status === 'running').length;
    const synced = enabled.filter((host) => host.state?.syncStatus === 'ok').length;
    $('remoteSshSummary').replaceChildren(
      statusItem('SSH 客户端', data.ssh?.available ? '可用' : '未找到 ssh', {
        tone: data.ssh?.available ? 'ok' : 'warn',
        tip: data.ssh?.available
          ? prettyPath(data.ssh.path || '')
          : '桥接需要系统 ssh 客户端才能建立反向隧道和同步远端配置；请安装 OpenSSH。'
      }),
      statusItem('本机代理', data.proxy || '未连接', {
        mono: true,
        tone: data.proxy ? 'ok' : 'warn',
        tip: '远端模型请求经反向隧道回到这个本机桥接代理。'
      }),
      statusItem('远端端口', String(settings.port), {
        mono: true,
        tip: '远端仅监听 127.0.0.1:<端口>，再转发到本机桥接代理；修改后会重新同步远端环境并重建隧道。'
      }),
      statusItem('主机', enabled.length ? `已启用 ${enabled.length} / ${hosts.length}` : `未启用（发现 ${hosts.length} 台）`, {
        tone: enabled.length ? 'ok' : '',
        tip: '只有显式启用的主机会建立隧道并写入远端 ~/.magpie-cursor-bridge/ca.crt 与带标记的 bash 登录 profile 块。'
      }),
      statusItem('隧道', enabled.length ? `${running} 运行 / ${enabled.length} 启用` : '未启用', {
        tone: enabled.length && running === enabled.length ? 'ok' : (enabled.length ? 'warn' : ''),
        tip: '每个启用主机对应一个独立的 ssh -N -R 进程；失败原因会显示在主机行。'
      }),
      statusItem('远端环境', enabled.length ? `${synced} 已同步 / ${enabled.length} 启用` : '未启用', {
        tone: enabled.length && synced === enabled.length ? 'ok' : (enabled.length ? 'warn' : ''),
        tip: '远端环境同步成功后，请完全退出并重开 Agents Window（或断开重连远程主机），远端 daemon 才会读取新环境。'
      })
    );
    const portInput = $('remoteSshPort');
    if (portInput && document.activeElement !== portInput) portInput.value = String(settings.port);
    const list = $('remoteSshHosts');
    if (!hosts.length) {
      const empty = document.createElement('span');
      empty.className = 'hint remote-ssh-empty';
      empty.textContent = '未在 ~/.ssh/config 或 Agents Window 历史中发现 SSH 主机；请先在 Grok Build「远程机器 → 通过 SSH 连接」添加一次，或写入 ~/.ssh/config 后点「刷新」。';
      list.replaceChildren(empty);
    } else {
      const rows = hosts.map((host) => {
        const row = document.createElement('div');
        row.className = 'remote-ssh-host';
        const name = document.createElement('span');
        name.className = 'remote-ssh-host-name';
        name.textContent = host.name;
        const view = remoteSshHostView(host);
        const meta = document.createElement('span');
        meta.className = 'remote-ssh-host-meta';
        const source = remoteSshSourceLabel(host);
        meta.textContent = `${source ? `${source} · ` : ''}${view.text}`;
        if (view.tone === 'warn') meta.dataset.tone = 'warn';
        const actions = document.createElement('span');
        actions.className = 'remote-ssh-host-actions';
        if (host.enabled) {
          const resync = document.createElement('button');
          resync.type = 'button';
          resync.className = 'ghost link';
          resync.textContent = '重新同步';
          resync.addEventListener('click', () => changeRemoteSsh({action: 'resync', host: host.name}));
          const disable = document.createElement('button');
          disable.type = 'button';
          disable.className = 'ghost';
          disable.textContent = '停用';
          disable.addEventListener('click', () => changeRemoteSsh({action: 'disable', host: host.name}));
          actions.append(resync, disable);
        } else {
          const enable = document.createElement('button');
          enable.type = 'button';
          enable.className = 'primary';
          enable.textContent = '启用';
          enable.addEventListener('click', () => changeRemoteSsh({action: 'enable', host: host.name}));
          actions.append(enable);
        }
        row.append(name, meta, actions);
        return row;
      });
      list.replaceChildren(...rows);
    }
    $('remoteSshHostsHint').textContent = hosts.length
      ? `发现 ${hosts.length} 台；逐个启用，默认关闭`
      : '未发现 SSH 主机';
    $('remoteSshState').textContent = !data.ssh?.available
      ? '缺少 ssh'
      : (enabled.length ? `已启用 ${enabled.length} 台` : (hosts.length ? '可启用' : '未发现主机'));
  }

  async function loadRemoteSsh({force = false} = {}) {
    if (remoteSsh.loading) return;
    const open = $('remoteSshCard')?.open;
    if (!force && !open) return;
    remoteSsh.loading = true;
    try {
      const data = await api('/api/remote-ssh');
      remoteSsh = {at: Date.now(), data, loading: false};
      renderRemoteSsh(data);
    } catch (error) {
      remoteSsh.loading = false;
      if ($('remoteSshState')) $('remoteSshState').textContent = '读取失败';
      if (force) notice(`读取 Remote-SSH 状态失败：${error.message}`, 'error');
    }
  }

  async function changeRemoteSsh(payload) {
    try {
      await api('/api/remote-ssh', {method: 'POST', body: payload});
      const messages = {
        enable: '已启用 Remote-SSH 主机；桥接将在数秒内配置远端环境，完成后请完全退出并重开 Agents Window',
        disable: '已停用 Remote-SSH 主机；后台将清理远端代理环境',
        resync: '已请求重新同步远端环境；数秒内生效，之后请完全退出并重开 Agents Window',
        'set-port': '远端端口已保存；桥接将重新同步远端环境并重建隧道，请重开 Agents Window'
      };
      notice(messages[payload.action] || '操作完成', 'ok');
      await loadRemoteSsh({force: true});
      // The supervisor applies settings on its next loop pass; refresh once
      // more so the card shows the started tunnel/sync instead of "waiting".
      setTimeout(() => { if ($('remoteSshCard')?.open) loadRemoteSsh({force: true}); }, 2800);
    } catch (error) {
      notice(`操作失败：${error.message}`, 'error');
    }
  }

  async function saveRemoteSshPort() {
    const raw = $('remoteSshPort').value.trim();
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      notice('远端代理端口需为 1024–65535 的整数', 'error');
      return;
    }
    await changeRemoteSsh({action: 'set-port', port});
  }

  async function changeAgentCli(action) {
    const labels = {
      install: '包装器已安装',
      remove: '包装器已移除',
      'hook-install': '已启用直接接管，重新打开终端或执行 source ~/.zshrc 后生效',
      'hook-remove': '已停用直接接管',
      'env-hook-install': '已重新注入 Agents Window 环境；请完全退出（Cmd+Q）并重开 Grok Build',
      'windows-entry-remove': '已恢复 Windows 官方开始菜单入口',
      'env-fix-local-loop': '已写入 local-loop 覆盖；请完全退出并重开 Grok Build',
      'entry-install': '已接管官方 cursor-agent 入口：Orca 聊天等直接调用会走桥接',
      'entry-remove': '已恢复官方 cursor-agent 入口',
      'orca-install': '已开启 Orca 自动接管',
      'orca-remove': '已关闭 Orca 兜底接管（官方入口不受影响）'
    };
    try {
      const data = await api('/api/cursor-agent', {method: 'POST', body: {action}});
      const label = data.kind === 'windows-launch' && action === 'env-hook-install'
        ? '已安装/修复 Windows 启动入口；请完全退出 Grok Build 后从开始菜单该入口启动'
        : (action === 'entry-remove' && data.reason === 'missing-backup'
          ? '官方 cursor-agent 备份缺失，已删除包装器（本机可能没有官方启动器）'
          : (labels[action] || '操作完成'));
      const pending = data.pending === 'running' ? '；Orca 退出后自动生效' : '';
      const missing = data.reason === 'missing' ? '（未检测到 Orca，安装后自动生效）' : '';
      const noWrapper = data.reason === 'wrapper-missing' ? '（未安装 cursor-agent 包装器，已跳过）' : '';
      const detail = prettyPath(data.path || data.launcher || '');
      notice(`${label}${pending}${missing}${noWrapper}${detail ? `：${detail}` : ''}`, 'ok');
      // The two Orca controls share one stored intent. Keep the editable
      // parameter in step with the button, otherwise a later "save" in the
      // other form would post the stale value and silently undo this action.
      if (action === 'orca-install' || action === 'orca-remove') {
        const value = action === 'orca-install' ? 'on' : 'off';
        $('orcaTakeover').value = value;
        if (lastOverview?.settings?.values) lastOverview.settings.values.orcaTakeover = value;
      }
      await loadAgentCli({force: true});
    } catch (error) {
      notice(`操作失败：${error.message}`, 'error');
    }
  }

  async function toggleAgentTakeover() {
    const select = $('agentTakeover');
    const value = select.value;
    const enable = value !== 'off';
    const official = value === 'both';
    select.disabled = true;
    try {
      const data = await api('/api/cursor-agent', {method: 'POST', body: {action: enable ? 'hook-install' : 'hook-remove'}});
      // "Official + Magpie" pairs the takeover with the catalogue merge in the
      // same click; the merge restarts the engine, so the notice says so.
      let restart = '';
      if (enable) {
        const current = lastOverview?.settings?.values?.showOfficialModels === true;
        if (current !== official) {
          const saved = await api('/api/settings', {method: 'POST', body: {showOfficialModels: official}});
          if (lastOverview?.settings) lastOverview.settings.values = saved.settings;
          $('showOfficialModels').value = official ? 'on' : 'off';
          if (official) restart = '；引擎将在数秒内重启，当前对话可能中断一次';
        }
      }
      notice(!enable
        ? '已关闭直接接管（官方模型设置保持不变）'
        : (official
          ? `已开启直接接管并合并官方模型，重新打开终端后生效${restart}`
          : `已开启直接接管（仅 Magpie 模型），重新打开终端后生效${data.path ? `：${prettyPath(data.path)}` : ''}`), 'ok');
      await loadAgentCli({force: true});
      loadStatus({quiet: true});
    } catch (error) {
      // Restore from the server's view rather than guessing the previous value.
      const installed = agentCli.data?.shellHook?.installed === true;
      const merged = lastOverview?.settings?.values?.showOfficialModels === true;
      select.value = !installed ? 'off' : (merged ? 'both' : 'magpie');
      notice(`切换接管失败：${error.message}`, 'error');
    } finally {
      select.disabled = !(agentCli.data?.shellHook?.supported ?? false);
    }
  }

  async function copyAgentCli() {
    const text = agentCommandText;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      notice('启动命令已复制', 'ok');
    } catch {
      notice('复制失败，请手动选择命令行文本', 'error');
    }
  }

  function renderDiagHints(hints) {
    $('diagHints').replaceChildren(...(hints || []).map((hint) => {
      const node = document.createElement('div');
      node.className = 'notice';
      node.dataset.kind = 'warning';
      const label = document.createElement('strong');
      label.textContent = hint.label;
      node.append(label, document.createTextNode(` · ${hint.hint}`));
      return node;
    }));
  }

  async function loadLogs() {
    const name = $('logName').value;
    const tail = $('logTail').value;
    $('diagState').textContent = '读取中…';
    try {
      const data = await api(`/api/logs?name=${encodeURIComponent(name)}&tail=${encodeURIComponent(tail)}`);
      renderDiagHints(data.hints);
      $('diagOutput').hidden = false;
      $('diagOutput').textContent = data.exists
        ? `${data.text || '（日志为空）'}\n\n— ${data.name} · ${numberText(data.size)} B${data.truncated ? ' · 仅显示尾部' : ''} —`
        : `日志文件不存在：${prettyPath(data.path)}`;
      $('diagState').textContent = data.exists
        ? `${numberText(data.lines)} 行${data.truncated ? ' · 已截断' : ''}`
        : '未创建';
    } catch (error) {
      $('diagState').textContent = '读取失败';
      $('diagOutput').hidden = false;
      $('diagOutput').textContent = `读取失败：${error.message}`;
    }
  }

  async function checkUpdate() {
    const button = $('updateCheck');
    const label = button.textContent;
    button.disabled = true;
    button.textContent = '检查中…';
    try {
      // force=1 skips the server's 10-minute cache, so the button really asks
      // GitHub. A repeated click within seconds reuses that answer instead.
      const data = await api('/api/update?force=1');
      if (!data.ok) {
        openUpdateDialog({title: '检查更新失败', hint: data.error || '请稍后再试', failed: true});
        return;
      }
      const subtitle = data.updateAvailable && data.published && !Number.isNaN(new Date(data.published).getTime())
        ? `发布于 ${timeText(data.published).slice(0, 10)}`
        : '';
      const hint = data.updateAvailable
        ? (data.canUpgrade
            ? '升级会自动重启桥接后台，当前对话可能中断一次。'
            : '当前安装方式不支持一键升级，请打开 Release 页面按说明升级。')
        : '当前已是 GitHub 上的最新版本。';
      openUpdateDialog({
        title: data.updateAvailable ? '发现新版本' : '已是最新版本',
        subtitle,
        current: `v${data.current}`,
        latest: `v${data.latest}`,
        hint,
        upgradeable: data.updateAvailable,
        canUpgrade: data.canUpgrade,
        url: data.url
      });
    } catch (error) {
      openUpdateDialog({title: '检查更新失败', hint: error.message, failed: true});
    } finally {
      button.disabled = false;
      button.textContent = label;
    }
  }

  // Every check result, "already current" included, lands in this one dialog;
  // the top notice bar stays for actions such as start/stop.
  function openUpdateDialog({title, subtitle = '', current = '', latest = '', hint = '', upgradeable = false, canUpgrade = false, url = null, failed = false}) {
    $('updateTitle').textContent = title;
    $('updateSubtitle').textContent = subtitle;
    $('updateSubtitle').hidden = !subtitle;
    $('updateVersions').hidden = failed;
    $('updateCurrent').textContent = current;
    $('updateLatest').textContent = latest;
    $('updateLatestWrap').hidden = !upgradeable;
    $('updateArrow').hidden = !upgradeable;
    $('updateHint').textContent = hint;
    $('updateLink').hidden = !url || !upgradeable;
    if (url) $('updateLink').href = url;
    $('updateRun').hidden = !canUpgrade;
    $('updateRun').dataset.version = latest;
    $('updateLater').textContent = upgradeable ? '稍后' : '关闭';
    $('updateState').textContent = '';
    const dialog = $('updateDialog');
    if (!dialog.open) {
      dialog.showModal();
      // showModal() focuses the first control, which paints the global
      // focus-visible ring on the close button; the dialog itself is the
      // neutral place to start.
      dialog.focus();
    }
  }

  function stopUpdatePolling() {
    if (updatePollTimer) clearTimeout(updatePollTimer);
    updatePollTimer = null;
  }

  function pollUpdateState() {
    updatePollTimer = null;
    api('/api/update/state').then((state) => {
      updatePollFailures = 0;
      if (state.state === 'running') {
        $('updateState').textContent = '升级正在进行…（后台安装中，页面可能短暂断开）';
        updatePollTimer = setTimeout(pollUpdateState, 1500);
        return;
      }
      if (state.state === 'done') {
        $('updateState').textContent = '升级完成，正在重新加载控制台…';
        notice(`已升级到 v${state.to || ''}，后台已重启。`, 'ok');
        setTimeout(() => location.reload(), 2500);
        return;
      }
      if (state.state === 'failed') {
        const lastLine = String(state.logTail || '').split(/\r?\n/).filter(Boolean).pop() || '';
        $('updateState').textContent = `升级失败：${state.error || '安装未完成'}${lastLine ? `（${lastLine.slice(0, 200)}）` : ''}`;
        stopUpdatePolling();
        return;
      }
      $('updateState').textContent = '升级状态未知，请刷新页面查看版本';
    }).catch(() => {
      // A Magpie host swap can break the page's connection while the detached
      // installer keeps running; keep polling instead of showing "Load failed".
      updatePollFailures += 1;
      $('updateState').textContent = '升级正在进行，控制台连接暂时中断；稍后刷新页面查看结果。';
      updatePollTimer = setTimeout(pollUpdateState, Math.min(5000, 1500 * updatePollFailures));
    });
  }

  function watchUpdate(state) {
    stopUpdatePolling();
    updatePollFailures = 0;
    if (state?.to) $('updateRun').dataset.version = state.to;
    $('updateRun').hidden = true;
    $('updateState').textContent = '升级正在进行…（后台安装中）';
    pollUpdateState();
  }

  async function resumeUpdate() {
    try {
      const state = await api('/api/update/state');
      if (state.state !== 'running') return;
      if (state.from) $('updateCurrent').textContent = `v${state.from}`;
      if (state.to) $('updateLatest').textContent = `v${state.to}`;
      $('updateHint').textContent = '升级已转入后台，正在安装；页面可能短暂断开。';
      $('updateLink').hidden = true;
      const dialog = $('updateDialog');
      if (!dialog.open) dialog.showModal();
      watchUpdate(state);
    } catch { /* no update state */ }
  }

  async function runUpdate() {
    const target = $('updateRun').dataset.version;
    if (!target) return;
    busy = '升级';
    setBusy(true);
    $('updateState').textContent = '正在升级…';
    try {
      const data = await api('/api/update', {method: 'POST', body: {confirm: true}});
      if (!data.updated) {
        $('updateState').textContent = data.message || '已是最新版本';
        return;
      }
      if (data.pending) {
        // The server detached the installer; poll the on-disk state instead of
        // waiting on a request that a Magpie host swap can abort.
        watchUpdate(data);
        return;
      }
      $('updateState').textContent = '升级完成，正在重新加载控制台…';
      notice(`已升级到 v${data.to}，后台已重启；请刷新页面或重启 Magpie 加载新控制台。`, 'ok');
      setTimeout(() => location.reload(), 2500);
    } catch (error) {
      $('updateState').textContent = `升级失败：${error.message}`;
    } finally {
      busy = null;
      setBusy(false);
    }
  }

  async function runSelfTestUI() {
    const button = $('selftestRun');
    button.disabled = true;
    $('selftestState').textContent = '正在检查…（模型请求最长 30 秒）';
    try {
      const data = await api('/api/selftest', {method: 'POST', body: {model: $('selftestModel').checked}});
      const result = data.result;
      const rows = (result.checks || []).map((check) => [
        check.label,
        check.skipped ? '跳过' : (check.ok ? '通过' : '失败'),
        check.detail,
        check.durationMs ? `${numberText(check.durationMs)} ms` : '—'
      ]);
      $('selftestResults').replaceChildren(dbTable(['检查', '结果', '详情', '耗时'], rows));
      $('selftestState').textContent = result.ok ? '自检通过' : '自检发现问题';
      notice(result.ok ? '自检通过：各层均正常。' : '自检发现问题，请查看「日志与诊断」明细。', result.ok ? 'ok' : 'error');
    } catch (error) {
      $('selftestState').textContent = '自检失败';
      notice(`自检失败：${error.message}`, 'error');
    } finally {
      button.disabled = false;
    }
  }

  async function exportDiagnostics() {
    $('diagState').textContent = '正在生成诊断包…';
    try {
      const data = await api('/api/diagnostics', {method: 'POST'});
      renderDiagHints(data.hints);
      $('diagState').textContent = '诊断包已保存';
      notice(`诊断包已保存：${prettyPath(data.file)}（日志已脱敏）。`, 'ok');
    } catch (error) {
      $('diagState').textContent = '生成失败';
      notice(`诊断包生成失败：${error.message}`, 'error');
    }
  }

  function wire() {
    for (const [id, action] of [['start', 'start'], ['stop', 'stop'], ['status', 'status'], ['restart', 'restart']]) {
      $(id).addEventListener('click', () => runAction(action));
    }
    // The reset path is destructive enough to deserve its own confirmation;
    // it kills every stray bridge process and clears the runtime state.
    $('forceReset').addEventListener('click', () => {
      if (isBusy()) return;
      const dialog = $('resetDialog');
      if (!dialog.open) dialog.showModal();
    });
    $('resetCancel').addEventListener('click', () => $('resetDialog').close());
    $('resetGo').addEventListener('click', () => {
      $('resetDialog').close();
      runAction('reset');
    });
    $('resetDialog').addEventListener('click', (event) => {
      if (event.target === $('resetDialog')) $('resetDialog').close();
    });
    $('agentConnect').addEventListener('click', connectAgent);
    const repo = window.__BRIDGE_REPO__ || '';
    if (repo) {
      $('github').href = repo;
      $('github').hidden = false;
      // Magpie's WebView blocks target="_blank"; ask the control service to
      // hand the URL to the host OS opener instead.
      $('github').addEventListener('click', async (event) => {
        event.preventDefault();
        try {
          await api('/api/open', {method: 'POST', body: {target: 'github'}});
        } catch (error) {
          notice(`打开 GitHub 失败：${error.message}`, 'error');
        }
      });
    }
    $('refresh').addEventListener('click', () => loadStatus());
    $('updateCheck').addEventListener('click', checkUpdate);
    $('updateRun').addEventListener('click', runUpdate);
    $('updateLater').addEventListener('click', () => $('updateDialog').close());
    $('updateClose').addEventListener('click', () => $('updateDialog').close());
    $('updateLink').addEventListener('click', async (event) => {
      event.preventDefault();
      const url = $('updateLink').href;
      if (!url) return;
      try {
        await api('/api/open', {method: 'POST', body: {target: 'release', url}});
      } catch (error) {
        notice(`打开 Release 说明失败：${error.message}`, 'error');
      }
    });
    $('reload').addEventListener('click', () => location.reload());
    $('dbCard').addEventListener('toggle', () => {
      if ($('dbCard').open && !dbData && !cleaning) loadDatabase();
      tellSize();
    });
    $('dbRefresh').addEventListener('click', () => loadDatabase({force: true}));
    $('dbDeep').addEventListener('click', () => loadDatabase({force: true, deep: true}));
    $('storeCard').addEventListener('toggle', () => {
      if ($('storeCard').open && !storeOverview && !storeLoading) loadStore();
    });
    $('storeRefresh').addEventListener('click', () => loadStore());
    $('storeWorkspace').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeKind').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeRange').addEventListener('change', () => {
      const custom = $('storeRange').value === 'custom';
      $('storeCustomRange').hidden = !custom;
      if (!custom) loadStoreSessions({reset: true});
    });
    $('storeRangeApply').addEventListener('click', () => loadStoreSessions({reset: true}));
    $('storePageSize').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeResetFilters').addEventListener('click', () => {
      $('storeWorkspace').value = '';
      $('storeKind').value = 'main';
      $('storeRange').value = 'all';
      $('storeNamed').value = 'all';
      $('storeMode').value = '';
      $('storeCustomRange').hidden = true;
      loadStoreSessions({reset: true});
    });
    $('storeNamed').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeMode').addEventListener('change', () => loadStoreSessions({reset: true}));
    $('storeShowTools').addEventListener('change', () => {
      if (storeDetail.id) openStoreSession(storeDetail.id);
    });
    $('storeDialogClose').addEventListener('click', () => $('storeValueDialog').close());
    for (const id of ['modelEndpointClose', 'modelEndpointOk']) {
      $(id).addEventListener('click', () => $('modelEndpointDialog').close());
    }
    for (const id of ['portDialogClose', 'portDialogOk']) {
      $(id).addEventListener('click', () => $('portDialog').close());
    }
    $('portDialog').addEventListener('click', (event) => {
      if (event.target === $('portDialog')) $('portDialog').close();
    });
    $('storeValueDialog').addEventListener('click', (event) => {
      // A click on the backdrop targets the dialog element itself.
      if (event.target === $('storeValueDialog')) $('storeValueDialog').close();
    });
    $('storePrev').addEventListener('click', () => {
      storeOffset = Math.max(0, storeOffset - storePageSize());
      loadStoreSessions();
    });
    $('storeNext').addEventListener('click', () => {
      storeOffset += storePageSize();
      loadStoreSessions();
    });
    $('storeMessages').addEventListener('scroll', () => {
      const box = $('storeMessages');
      if (!storeChat.messages.length) return;
      if (box.scrollTop + box.clientHeight >= box.scrollHeight - 240) appendChatMessages();
    });
    $('storeDetailClose').addEventListener('click', () => {
      $('storeDetailDialog').close();
      storeDetail = {id: '', offset: 0, total: 0};
    });
    $('storeDetailDialog').addEventListener('click', (event) => {
      if (event.target === $('storeDetailDialog')) $('storeDetailDialog').close();
    });
    $('storeBulkDelete').addEventListener('click', () => {
      if (storeSelected.size) openStoreDelete([...storeSelected]);
    });
    $('storeBulkClear').addEventListener('click', () => {
      storeSelected.clear();
      updateStoreSelection();
      loadStoreSessions();
    });
    $('storeCleanDelete').addEventListener('click', deleteFilteredStore);
    $('storeVacuum').addEventListener('click', openStoreVacuum);
    $('storeDeleteWord').addEventListener('input', storeDeleteReady);
    $('storeDeleteCursor').addEventListener('change', storeDeleteReady);
    $('storeDeleteGo').addEventListener('click', confirmStoreDelete);
    $('storeDeleteCancel').addEventListener('click', () => $('storeDeleteDialog').close());
    $('storeDeleteDialog').addEventListener('click', (event) => {
      if (event.target === $('storeDeleteDialog')) $('storeDeleteDialog').close();
    });
    $('storeVacuumCursor').addEventListener('change', () => {
      $('storeVacuumGo').disabled = !$('storeVacuumCursor').checked;
    });
    $('storeVacuumGo').addEventListener('click', confirmStoreVacuum);
    $('storeVacuumCancel').addEventListener('click', () => $('storeVacuumDialog').close());
    $('storeVacuumDialog').addEventListener('click', (event) => {
      if (event.target === $('storeVacuumDialog')) $('storeVacuumDialog').close();
    });
    $('storeKeyLoad').addEventListener('click', loadStoreKeyValue);
    $('storeKey').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') loadStoreKeyValue();
    });
    $('agentCliCard').addEventListener('toggle', () => {
      if ($('agentCliCard').open) loadAgentCli();
    });
    $('grokCliCard').addEventListener('toggle', () => {
      if ($('grokCliCard').open) loadGrokCli();
    });
    $('grokCliInstall').addEventListener('click', () => changeGrokCli('install'));
    $('grokCliRemove').addEventListener('click', () => changeGrokCli('remove'));
    $('grokCliCopy').addEventListener('click', copyGrokCli);
    $('grokTakeover').addEventListener('change', toggleGrokTakeover);
    $('agentCliInstall').addEventListener('click', () => changeAgentCli('install'));
    $('agentCliRemove').addEventListener('click', () => changeAgentCli('remove'));
    $('agentCliEnvInstall').addEventListener('click', () => changeAgentCli('env-hook-install'));
    const windowsEntryRemove = $('agentCliWindowsEntryRemove');
    if (windowsEntryRemove) windowsEntryRemove.addEventListener('click', () => changeAgentCli('windows-entry-remove'));
    $('agentCliLocalLoopFix').addEventListener('click', () => changeAgentCli('env-fix-local-loop'));
    $('agentCliEntryInstall').addEventListener('click', () => changeAgentCli('entry-install'));
    $('agentCliEntryRemove').addEventListener('click', () => changeAgentCli('entry-remove'));
    $('agentCliOrcaInstall').addEventListener('click', () => changeAgentCli('orca-install'));
    $('agentCliOrcaRemove').addEventListener('click', () => changeAgentCli('orca-remove'));
    $('agentCliCopy').addEventListener('click', copyAgentCli);
    $('remoteSshCard')?.addEventListener('toggle', () => {
      if ($('remoteSshCard').open) loadRemoteSsh({force: true});
    });
    $('refreshRemoteSsh')?.addEventListener('click', () => loadRemoteSsh({force: true}));
    $('saveRemoteSshPort')?.addEventListener('click', saveRemoteSshPort);
    $('remoteSshPort')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') { event.preventDefault(); saveRemoteSshPort(); }
    });
    $('agentTakeover').addEventListener('change', toggleAgentTakeover);
    $('callsCard').addEventListener('toggle', () => {
      if ($('callsCard').open && !callsData && !callsLoading) loadCalls();
    });
    $('callsRefresh').addEventListener('click', () => loadCalls());
    $('diagCard').addEventListener('toggle', () => {
      if ($('diagCard').open && !$('diagOutput').dataset.loaded) {
        $('diagOutput').dataset.loaded = '1';
        loadLogs();
      }
    });
    $('logRefresh').addEventListener('click', loadLogs);
    $('diagDownload').addEventListener('click', exportDiagnostics);
    $('selftestRun').addEventListener('click', runSelfTestUI);
    for (const button of document.querySelectorAll('[data-clean]')) {
      button.addEventListener('click', () => showCleanupConfirm(button.dataset.clean));
    }
    $('cleanDays').addEventListener('change', refreshCleanupPlan);
    $('dbVacuum').addEventListener('change', refreshCleanupPlan);
    $('dbBackup').addEventListener('change', refreshCleanupPlan);
    $('dbConfirmType').addEventListener('input', updateDbControls);
    $('dbConfirmGo').addEventListener('click', executeCleanup);
    $('dbConfirmCancel').addEventListener('click', () => {
      pendingClean = null;
      $('dbConfirm').hidden = true;
      $('dbConfirmHint').textContent = '';
      updateDbControls();
    });
    // Magpie opens plugin pages in a sandbox="allow-scripts" frame. Without
    // allow-forms the browser suppresses form submission entirely — the submit
    // event never fires, so a type="submit" button silently did nothing. Use a
    // click handler for the button and keep Enter working by intercepting it.
    $('saveSettings').addEventListener('click', saveSettings);
    $('settingsForm').addEventListener('submit', saveSettings);
    $('settingsForm').addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || event.target?.tagName === 'TEXTAREA') return;
      event.preventDefault();
      saveSettings(event);
    });
    $('settingsCard').addEventListener('toggle', renderSettingsState);
    $('httpProtocol')?.addEventListener('change', () => { httpProtocolDirty = true; });
    $('agentReviewMode')?.addEventListener('change', syncAgentReviewControls);
    $('agentReviewInstructionsReset')?.addEventListener('click', resetAgentReviewInstructions);
    $('agentReviewInstructions')?.addEventListener('input', updateAgentReviewInstructionsHint);
    $('saveAgentReview')?.addEventListener('click', saveAgentReviewSettings);
    $('autoReviewMode')?.addEventListener('change', syncAutoReviewControls);
    $('saveAutoReview')?.addEventListener('click', saveAutoReviewSettings);
    initSettingTips();
    $('saveModelNames').addEventListener('click', saveModelNames);
    $('modelNamesCard').addEventListener('toggle', () => {
      if ($('modelNamesCard').open && lastOverview) loadModelNames(lastOverview);
    });
    $('modelSearch').addEventListener('input', filterModelRows);
    const modelRows = $('modelNameRows');
    modelRows.addEventListener('change', (event) => {
      if (event.target.matches?.('input[data-show-model], select[data-endpoint-model]')) {
        const endpoint = event.target.matches?.('select[data-endpoint-model]');
        $('modelNamesStatus').textContent = endpoint
          ? '请求格式已改动：保存后请到 Grok Build（Cursor）的模型菜单刷新列表，并在新会话中重新选择模型，否则会出现 Unknown model ID'
          : '模型菜单有未保存改动，点击「保存全部」应用';
      }
    });
    modelRows.addEventListener('dragover', (event) => {
      if (!dragRow) return;
      event.preventDefault();
      const rows = [...modelRows.querySelectorAll('tr')].filter((row) => row !== dragRow);
      const next = rows.find((row) => {
        const box = row.getBoundingClientRect();
        return event.clientY < box.top + box.height / 2;
      });
      if (next) modelRows.insertBefore(dragRow, next);
      else modelRows.appendChild(dragRow);
    });
    modelRows.addEventListener('drop', (event) => {
      if (!dragRow) return;
      event.preventDefault();
      const row = dragRow;
      dragRow = null;
      dragSnapshot = null;
      row.classList.remove('dragging');
      saveModelOrder();
    });
    modelRows.addEventListener('dragend', () => {
      if (dragRow) {
        dragRow.classList.remove('dragging');
        if (dragSnapshot) modelRows.replaceChildren(...dragSnapshot);
        dragRow = null;
      }
      dragSnapshot = null;
    });
    modelRows.addEventListener('click', (event) => {
      const test = event.target.closest?.('button[data-test-model]');
      if (test) {
        testModelRow(test.dataset.testModel, test);
        return;
      }
      const button = event.target.closest?.('button[data-save-model]');
      if (button) saveModelRow(button.dataset.saveModel);
    });
    $('runMode').addEventListener('change', () => updateMemoryLimitHint($('runMode').value));
    $('resetSettings').addEventListener('click', () => {
      const defaults = lastOverview?.settings?.defaults || {runMode: 'default', memoryLimitMB: 512, subagentMode: 'async', orcaTakeover: 'on', showOfficialModels: false, refreshSeconds: 15, gatewayGraceSeconds: 60, logLimitMB: 4, tracesRetentionDays: 7, sessionsRetentionDays: 30};
      httpProtocolDirty = true;
      fillSettings(defaults);
      $('settingsHint').textContent = '已填入默认值，点击「保存」后生效';
    });
    for (const button of document.querySelectorAll('[data-target]')) {
      button.addEventListener('click', async () => {
        try {
          await api('/api/open', {method: 'POST', body: {target: button.dataset.target}});
        } catch (error) {
          notice(`打开失败：${error.message}`, 'error');
        }
      });
    }
    // Magpie opens plugin pages in a sandboxed frame and this page then
    // navigates the frame to 127.0.0.1. On Windows that makes the frame a
    // cross-origin OOPIF, where history.back() to the plugin page goes out to
    // the network (wails.localhost) and fails with ERR_CONNECTION_REFUSED; in
    // a standalone browser it only leaves the console. Show the port and how
    // to change it in Magpie instead of navigating back.
    $('back').addEventListener('click', () => {
      const dialog = $('portDialog');
      const shownPort = PORT || location.port || '3580';
      $('portDialogCurrent').textContent = `当前控制端口 127.0.0.1:${shownPort}`;
      let embedded = true;
      try { embedded = window.parent !== window; } catch { embedded = true; }
      $('portDialogEmbedded').hidden = !embedded;
      $('portDialogStandalone').hidden = embedded;
      if (dialog && !dialog.open) dialog.showModal();
    });
  }

  function tellSize() {
    try {
      parent.postMessage({
        magpie: 1,
        method: 'size',
        params: {height: Math.ceil(document.documentElement.getBoundingClientRect().height)}
      }, '*');
    } catch { /* not inside the panel */ }
  }

  function startPolling() {
    clearTimeout(pollTimer);
    const tick = async () => {
      if (document.visibilityState === 'visible' && !busy) await loadStatus({quiet: true});
      // A hidden panel or an idle bridge does not need five-second polling.
      const delay = document.visibilityState === 'visible' ? 5000 : 30000;
      pollTimer = setTimeout(tick, delay);
    };
    pollTimer = setTimeout(tick, 5000);
  }

  applyTheme();
  wire();
  resumeUpdate();
  loadStatus();
  startPolling();
  if ('ResizeObserver' in window) new ResizeObserver(tellSize).observe(document.documentElement);
  addEventListener('load', tellSize);
  setTimeout(tellSize, 0);
  setTimeout(tellSize, 300);
})();
