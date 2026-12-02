'use strict';

/**
 * Foogle 桌面客户端 · 渲染层
 *
 * 约束（CSP: default-src 'self'; script-src 'self'; connect-src 'none'）：
 *   - 不 fetch / 不 EventSource / 不 eval，所有网络一律走 window.desk.api
 *   - 日志与 SSE 由主进程转发（desk.tail / desk.onLog / desk.onEvent）
 *   - 只用 ES2020，无第三方依赖，无打包
 *
 * 数据来源（与 src/server.js 对齐）：
 *   GET  /api/accounts            → { accounts, stats, runtime, jobs }
 *   GET  /api/config              → { ok, config, meta:{chromeMajor,node,platform,liveSessions,statusLabels,actions} }
 *   PATCH/api/config              → { ok, config }
 *   GET  /api/jobs                → { ok, jobs, runtime }
 *   POST /api/batch               → { ok, queued, jobs }
 *   POST /api/proxies/check       → { ok, results }
 *   POST /api/stop-all            → { ok, closed }
 *   POST /api/accounts/import     → { ok, added, updated, skipped, items }
 *                                  新版再加 { dryRun, conflicts, errors, warnings, groups }
 *   GET  /api/accounts?tree=1     → { ok, tree:[{...master, slots, children}], standalone, stats, runtime, jobs }
 *   POST /api/accounts/:id/adopt  → { ok, adopted, slots }   （body { childIds }）
 *   POST /api/accounts/:id/release→ { ok, released, slots }  （body { childIds }）
 *   POST /api/accounts/delete     → { ok, removed }
 *   POST /api/accounts/:id/:act   → { ok, job } / { ok, info } / { ok, detail }
 */
(function () {
  /* ================================================================== *
   * 常量与静态表
   * ================================================================== */
  const MAX_LOGS = 3000;
  const POLL_OVERVIEW = 5000;
  const POLL_ACCOUNTS = 5000;
  const POLL_JOBS = 3000;
  const POLL_STATUS = 10000;

  const PAGE_META = {
    overview: { title: '概览', hint: '服务、账号与任务的一句话总览' },
    accounts: { title: '账号', hint: '筛选、批量动作与逐行操作' },
    sms: { title: '接码', hint: '手工取号 / 收码 / 释放，脱离自动化也能用' },
    tasks: { title: '任务队列', hint: '当前队列与最近任务记录' },
    logs: { title: '实时日志', hint: '服务端日志流，由主进程转发到界面' },
    settings: { title: '设置', hint: '服务配置写入 config/settings.json，客户端设置存 userData' }
    // 原「网页面板」独立页已并入账号页的内嵌面板（折叠区），不再是独立 section
  };

  // 兜底标签，真实值优先用 /api/config 的 meta.statusLabels（= src/store.js 的 STATUS）
  const STATUS_LABELS = {
    pending: '待处理',
    launching: '启动中',
    running: '执行中',
    logged_in: '已登录',
    otp_required: '需二次验证码',
    needs_verification: '需人工验证',
    captcha: '人机验证',
    bad_password: '密码错误',
    blocked: '被风控拦截',
    suspended: '账号被停用',
    logged_out: '未登录',
    closed: '已关闭',
    error: '出错'
  };

  const STATUS_TONE = {
    logged_in: 'ok',
    running: 'ok',
    launching: 'live',
    pending: 'dim',
    logged_out: 'dim',
    closed: 'dim',
    otp_required: 'warn',
    needs_verification: 'warn',
    captcha: 'warn',
    blocked: 'bad',
    bad_password: 'bad',
    suspended: 'bad',
    error: 'bad'
  };

  const JOB_TONE = { queued: 'dim', running: 'live', done: 'ok', failed: 'bad' };
  const JOB_LABEL = { queued: '排队', running: '运行中', done: '完成', failed: '失败' };

  const SVC_LABEL = {
    running: '服务运行中',
    attached: '已接管现有实例',
    starting: '服务启动中…',
    stopping: '服务停止中…',
    error: '服务异常',
    stopped: '服务未启动'
  };

  // 浏览器模式的显示名。键必须与 src/proxy-plan.js#MODES 一致，
  // 漏一个就退回显示原始值（'edge' 曾经因为 MODES 缺 edge 被归一成 sidecar，概览里显示成 sidecar）。
  const MODE_LABEL = {
    sidecar: 'sidecar',
    edge: 'Edge',
    chrome: 'Chrome',
    chromium: 'Chromium',
    attach: 'Attach'
  };
  const modeLabel = (m) => MODE_LABEL[String(m || '').toLowerCase()] || String(m || '');

  const SVC_DOT = { running: 'on', attached: 'on', starting: 'warn', stopping: 'warn', error: 'err', stopped: 'off' };

  // 行操作全表：所有动作的唯一来源。
  //   ROW_PRIMARY   → 行上常驻 3 个按钮（其余收进「⋯」菜单，避免 12 个竖排）
  //   ROW_MENU_*    → 菜单里的两组，顺序即显示顺序
  // 每个动作最终都走 POST /api/accounts/:id/<act>（data-act 分发），
  // 例外：set-browser / reset-profile 是客户端本地流程（PATCH + profile 接口）。
  const ROW_ACTIONS = [
    ['launch', '启动'],
    ['login', '登录'],
    ['watchlogin', '监听登录'],
    ['family', '邀请'],
    ['familyaccept', '接受邀请'],
    ['payments', '关支付'],
    ['chain', '链路'],
    ['probe', '核对'],
    ['warmup', '预热'],
    ['qrdowngrade', 'QR降级'],
    ['focus', '置前'],
    ['proxy-check', '测代理'],
    ['set-browser', '切浏览器'],
    ['reset-profile', '清 profile'],
    ['close', '关闭'],
    ['adopt', '挂载子号'],
    ['release', '解除全部子号']
  ];

  const ROW_PRIMARY = ['launch', 'chain', 'close'];
  // watchlogin 紧跟在 login 后面：两者是一对 —— login 会导航，watchlogin 只监听。
  // 用户手动过验证码时**只能**点 watchlogin，点 login 会把现场冲掉。
  const ROW_MENU_BROWSER = ['login', 'watchlogin', 'family', 'familyaccept', 'payments', 'probe', 'warmup', 'qrdowngrade'];
  const ROW_MENU_ADMIN = ['focus', 'proxy-check', 'set-browser', 'reset-profile'];
  // 母号专属：挂载 / 解除子号也收进菜单，行上永远只有 3 个主按钮
  const ROW_MENU_FAMILY = ['adopt', 'release'];

  /** 动作 → 文案（ROW_ACTIONS 是唯一来源，查不到就显示原值） */
  function rowActionLabel(act) {
    const hit = ROW_ACTIONS.find((p) => p[0] === act);
    return hit ? hit[1] : act;
  }

  /**
   * 某账号当前「在排队 / 正在跑」的动作集合，用来禁用重复动作按钮。
   *
   * 判定必须与服务端 runner.submit 的去重口径完全一致：queued + running 算占用，
   * done / failed 不算（否则失败一次就永久锁死按钮）。数据来自 /api/jobs（state.jobs）。
   *
   * 界面这一层是「别让人点出第二条」，服务端的 DUPLICATE_JOB/409 才是兜底；两边都要有，
   * 因为 jobs 列表可能比真实状态晚几百毫秒。
   */
  function busyActionsOf(accountId) {
    const set = new Set();
    for (const j of state.jobs || []) {
      if (!j || j.accountId !== accountId) continue;
      if (j.state === 'queued' || j.state === 'running') set.add(String(j.action || ''));
    }
    return set;
  }

  /**
   * 服务端 409（DUPLICATE_JOB）的判定。
   * api() 把响应体挂在 err.data 上，所以 existingJobId 与 status 两个口子都要看：
   * 老版本服务端只有 message、新版本才有 existingJobId。
   */
  function isDuplicateJob(e) {
    if (!e) return false;
    if (Number(e.status) === 409) return true;
    if (String(e.code || '') === 'DUPLICATE_JOB') return true;
    const d = e.data && typeof e.data === 'object' ? e.data : {};
    return Boolean(d.existingJobId);
  }

  /** 只把「会禁用按钮」的信息拼成签名：队列状态没变就不重渲染，避免账号页每 3s 闪一次 */
  function busySignature(jobs) {
    return (jobs || [])
      .filter((j) => j && (j.state === 'queued' || j.state === 'running'))
      .map((j) => `${j.accountId}:${j.action}:${j.state}`)
      .sort()
      .join('|');
  }

  /** 每行「⋯」菜单的可选项：渲染行时记录，打开浮层时读（Map<id, {role,invite,items}>） */
  const rowMenuStore = new Map();
  // 当前打开的浮层节点（同一时间只开一个）
  let rowMenuEl = null;
  // 外部点击关闭只绑一次（renderAccounts 会反复跑）
  let rowMenuOutsideBound = false;

  // 账号页视图（内存记忆，默认树形）
  const VIEW_KEYS = [
    ['tree', '树形'],
    ['flat', '扁平'],
    ['master', '仅母号'],
    ['child', '仅子号']
  ];

  // 邀请状态 → 徽章配色/文案（joined 绿 / sent 蓝 / pending 灰 / rejected|conflict 红）
  const INVITE_TONE = { joined: 'ok', sent: 'live', pending: 'dim', rejected: 'bad', conflict: 'bad' };
  const INVITE_LABEL = { joined: '已加入', sent: '已发送', pending: '待确认', rejected: '被拒绝', conflict: '冲突' };

  // 子号单步「接受邀请」的中间态文案：服务端会回 state，失败提示要带上它
  const ACCEPT_STATE_LABEL = {
    joined: '已加入家庭',
    no_invite: '没有待处理的邀请',
    captcha: '停在人机验证',
    rejected: '邀请被拒绝',
    conflict: '账号冲突',
    unknown: '结果未知，需人工确认'
  };

  // 服务端 accountView() 只在 role === 'master' 时挂 slots，其它角色该字段是 undefined。
  // 所有读 slots 的地方都先过 normSlots，拿到的永远是 {used, capacity, free, overCapacity}。
  const SLOTS_FALLBACK = { used: 0, capacity: 5, free: 5, overCapacity: false };

  function normSlots(raw) {
    if (!raw || typeof raw !== 'object') return Object.assign({}, SLOTS_FALLBACK);
    const used = Math.max(0, Number(raw.used) || 0);
    const capNum = Number(raw.capacity);
    const capacity = Number.isFinite(capNum) && capNum >= 0 ? capNum : SLOTS_FALLBACK.capacity;
    const freeNum = Number(raw.free);
    let free;
    if (raw.free != null && Number.isFinite(freeNum)) free = Math.max(0, freeNum);
    else free = capacity > 0 ? Math.max(0, capacity - used) : 0;
    const overCapacity = Boolean(raw.overCapacity) || (capacity > 0 && used > capacity);
    return { used, capacity, free, overCapacity };
  }

  /** 动作返回/错误体里挖 state：顶层、job、job.result、result 都可能带 */
  function actionStateOf(src) {
    const d = src && typeof src === 'object' ? src : {};
    const job = d.job && typeof d.job === 'object' ? d.job : {};
    const result = d.result && typeof d.result === 'object' ? d.result : {};
    const jobResult = job.result && typeof job.result === 'object' ? job.result : {};
    const state = d.state || jobResult.state || job.state || result.state || '';
    return String(state == null ? '' : state).toLowerCase();
  }

  function stateText(state) {
    const s = String(state || '').toLowerCase();
    return s ? ACCEPT_STATE_LABEL[s] || s : '';
  }

  const STANDALONE_GROUP = '__standalone__';

  // 「填入示例」：母号块 + 子号缩进写法
  const IMPORT_SAMPLE = [
    '[master.a@gmail.com]',
    'child.a1@gmail.com-----pw1---null--JBSWY3DPEHPK3PXP',
    '  child.a2@gmail.com---pw2----null----1.2.3.4:8080',
    'master.b@gmail.com|pw3|GEZDGNBVGY3TQOJQ',
    '  child.b1@gmail.com 密码=pw4 2fa=JBSWY3DPEHPK3PXP'
  ].join('\n');

  /* ================================================================== *
   * 运行时状态
   * ================================================================== */
  const state = {
    page: 'overview',
    svc: null,
    svcBusy: false,
    lastFailAt: 0,
    accounts: [],
    stats: {},
    runtime: {},
    jobs: [],
    selected: new Set(),
    emailById: new Map(),
    filter: '',
    q: '',
    // ---- 母子树形视图（服务端 ?tree=1 未就绪时 treeSupported=false，退回老扁平观感）----
    accountsView: 'tree',
    tree: [],
    standalone: [],
    treeSupported: true,
    treeCollapsed: new Set(),
    groupCollapsed: new Set(),
    ovAccounts: [],
    config: null,
    meta: null,
    statusLabels: null,
    // 设置页「profile 大小」用的上下文：最后打开过的账号
    lastProfileId: '',
    ovJobs: [],
    logs: [],
    logDirty: true,
    logPaused: false,
    logFilter: '',
    // 账号页右栏「运行日志」的环形缓冲（最多 12 行）
    sideLogs: [],
    // 2FA 码缓存：id → { code, remaining }
    totp: {},
    // 接码页：卡片 + 下拉选项 + 上次选的组合
    sms: { cards: [], balance: '', countries: [], services: [], country: '', service: '' }
  };

  const inflight = new Set();

  /* ================================================================== *
   * 小工具
   * ================================================================== */
  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  // 行渲染已全部改为 DOM 构造，不再拼 HTML 字符串；这个转义器留给后续需要拼字符串的场景
  const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
  }

  function clip(v, n) {
    const s = String(v == null ? '' : v);
    return s.length > n ? s.slice(0, Math.max(0, n - 1)) + '…' : s;
  }

  /**
   * 轻量 DOM 构造器：新代码一律走它（textContent / setAttribute），
   * 不再拼 HTML 字符串，用户数据里的尖括号不会变成标签。
   * props: class / text / dataset / style(对象) / checked / disabled / hidden 及其余属性
   */
  function el(tag, props, kids) {
    const node = document.createElement(tag);
    if (props) {
      for (const key of Object.keys(props)) {
        const v = props[key];
        if (v == null || v === false) continue;
        if (key === 'class') node.className = String(v);
        else if (key === 'text') node.textContent = String(v);
        else if (key === 'style') {
          if (typeof v === 'object') Object.assign(node.style, v);
          else node.setAttribute('style', String(v));
        } else if (key === 'dataset') {
          for (const d of Object.keys(v)) if (v[d] != null) node.dataset[d] = String(v[d]);
        } else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'indeterminate') {
          node[key] = Boolean(v);
        } else {
          node.setAttribute(key, String(v));
        }
      }
    }
    if (kids != null) {
      const list = Array.isArray(kids) ? kids : [kids];
      for (const kid of list) {
        if (kid == null || kid === false) continue;
        node.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
      }
    }
    return node;
  }

  function badgeNode(text, tone, opts) {
    const o = opts || {};
    const span = el('span', { class: `badge ${tone || 'dim'}` });
    span.textContent = String(text == null ? '' : text);
    if (o.title) span.title = String(o.title);
    if (o.dataset) for (const d of Object.keys(o.dataset)) span.dataset[d] = String(o.dataset[d]);
    if (o.style) Object.assign(span.style, o.style);
    return span;
  }

  const pad2 = (n) => String(n).padStart(2, '0');

  /** 时间统一 HH:mm:ss */
  function fmtTime(ts) {
    const n = Number(ts);
    if (!n || !Number.isFinite(n)) return '—';
    const d = new Date(n);
    if (Number.isNaN(d.getTime())) return '—';
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  /** 毫秒 → 人读 */
  function fmtDur(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n < 1000) return `${Math.round(n)}ms`;
    const s = n / 1000;
    if (s < 60) return `${s.toFixed(1)}s`;
    const m = Math.floor(s / 60);
    const rest = Math.round(s - m * 60);
    if (m < 60) return `${m}m${pad2(rest)}s`;
    const h = Math.floor(m / 60);
    return `${h}h${pad2(m - h * 60)}m`;
  }

  function fmtUptime(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n) || n <= 0) return '';
    const total = Math.floor(n / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total - h * 3600) / 60);
    const s = total % 60;
    if (h) return `${h}h ${m}m`;
    if (m) return `${m}m ${s}s`;
    return `${s}s`;
  }

  /** 字节 → 人读（profile 目录大小用） */
  function fmtBytes(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '0 B';
    if (v < 1024) return `${Math.round(v)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let x = v / 1024;
    let i = 0;
    while (x >= 1024 && i < units.length - 1) {
      x /= 1024;
      i++;
    }
    return `${x.toFixed(x >= 100 ? 0 : 1)} ${units[i]}`;
  }

  function joinPath(root, name) {    const base = String(root == null ? '' : root).replace(/[\\/]+$/, '');
    if (!base) return name;
    const sep = window.desk && window.desk.platform === 'win32' ? '\\' : '/';
    return `${base}${sep}${name}`;
  }

  /* ================================================================== *
   * 通用 UI：toast / 状态栏 / 页面标题
   * ================================================================== */
  let toastTimer = 0;

  function toast(msg, kind) {
    const box = $('#toast');
    if (!box) return;
    box.textContent = String(msg == null ? '' : msg);
    box.className = 'toast' + (kind === 'ok' ? ' ok' : kind === 'bad' ? ' bad' : '');
    box.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      box.hidden = true;
    }, 3000);
  }

  function setStLeft(msg) {
    const el = $('#stLeft');
    if (el) el.textContent = String(msg == null ? '' : msg);
  }

  function setStRight(st) {
    const s = st || state.svc || {};
    const parts = [];
    if (s.baseUrl) parts.push(s.baseUrl);
    if (s.state) parts.push(s.state);
    const el = $('#stRight');
    if (el) {
      el.textContent = parts.join(' · ');
      el.title = s.lastError || '';
    }
  }

  function setPageHint(key) {
    const el = $('#pageHint');
    if (!el) return;
    const meta = PAGE_META[key] || PAGE_META.overview;
    el.textContent = meta.hint;
  }

  /* ================================================================== *
   * API 通道（唯一网络出口）
   * ================================================================== */
  function svcReady() {
    const s = state.svc;
    return Boolean(s && (s.state === 'running' || s.state === 'attached'));
  }

  async function api(method, path, body) {
    const desk = window.desk;
    if (!desk || typeof desk.api !== 'function') throw new Error('客户端桥未就绪（desk.api 缺失）');
    const res = await desk.api(method, path, body);
    if (!res || typeof res !== 'object') throw new Error('主进程没有返回结果');
    if (res.ok) return res.data == null ? {} : res.data;
    const data = res.data && typeof res.data === 'object' ? res.data : {};
    const msg =
      res.error ||
      data.error ||
      (data.raw ? String(data.raw).slice(0, 200) : '') ||
      `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    // 409 等错误体里可能带 conflicts/errors，挂到 err 上供调用方展示
    err.data = data;
    throw err;
  }

  async function once(key, fn) {
    if (inflight.has(key)) return undefined;
    inflight.add(key);
    try {
      return await fn();
    } finally {
      inflight.delete(key);
    }
  }

  /**
   * 有些接口会 HTTP 200 但 body 里 ok:false（沿用服务端的约定），
   * 这里统一把它转成 Error，并保留 data 供调用方展示 conflicts。
   */
  function bodyError(data, fallback) {
    const d = data && typeof data === 'object' ? data : {};
    const err = new Error(d.error || d.message || d.detail || fallback || '操作失败');
    err.data = d;
    err.status = Number(d.status) || 0;
    return err;
  }

  function fail(label, e) {
    const msg = `${label}失败：${(e && e.message) || e}`;
    state.lastFailAt = Date.now();
    setStLeft(msg);
    toast(msg, 'bad');
    // eslint-disable-next-line no-console
    console.error(`[app] ${label}`, e);
  }

  function notReady() {
    const s = state.svc;
    setStLeft(s ? `${SVC_LABEL[s.state] || s.state}，等待服务就绪` : '服务状态未知，等待主进程回报');
  }

  /* ================================================================== *
   * 侧栏：服务状态
   * ================================================================== */
  function renderService(st) {
    if (st && st.state) state.svc = st;
    const s = state.svc || {};
    const key = s.state || 'stopped';

    const dot = $('#svcDot');
    if (dot) dot.className = `dot ${SVC_DOT[key] || 'off'}`;

    const text = $('#svcText');
    if (text) {
      text.textContent = SVC_LABEL[key] || key;
      text.title = s.lastError || '';
    }

    const addr = $('#svcAddr');
    if (addr) addr.textContent = s.baseUrl ? String(s.baseUrl).replace(/^https?:\/\//, '') : '127.0.0.1:8787';

    setStRight(s);
    updateServiceButtons();
  }

  function updateServiceButtons() {
    const key = (state.svc && state.svc.state) || 'stopped';
    const busy = state.svcBusy || key === 'starting' || key === 'stopping';
    const up = key === 'running' || key === 'attached';
    const start = $('#btnSvcStart');
    const stop = $('#btnSvcStop');
    const restart = $('#btnSvcRestart');
    if (start) start.disabled = busy || up;
    if (stop) stop.disabled = busy || key === 'stopped';
    if (restart) restart.disabled = busy || key === 'stopped';
  }

  async function refreshStatus() {
    if (!window.desk || typeof window.desk.status !== 'function') return null;
    return once('status', async () => {
      try {
        const st = await window.desk.status();
        renderService(st);
        return st;
      } catch (e) {
        fail('读取服务状态', e);
        return null;
      }
    });
  }

  async function doService(op) {
    const label = { start: '启动', stop: '停止', restart: '重启' }[op] || op;
    if (!window.desk || typeof window.desk.service !== 'function') return toast('客户端桥未就绪', 'bad');
    state.svcBusy = true;
    updateServiceButtons();
    try {
      const st = await window.desk.service(op);
      if (st && st.state) {
        renderService(st);
        toast(`服务${label}：${SVC_LABEL[st.state] || st.state}`, st.state === 'error' ? 'bad' : 'ok');
      } else {
        toast(`服务${label}已请求`, 'ok');
      }
      if (svcReady()) refreshCurrent();
    } catch (e) {
      fail(`服务${label}`, e);
    } finally {
      state.svcBusy = false;
      await refreshStatus();
    }
  }

  /* ================================================================== *
   * 路由
   * ================================================================== */
  function parsePage() {
    try {
      const p = new URLSearchParams(location.search || '').get('page') || '';
      return PAGE_META[p] ? p : 'overview';
    } catch {
      return 'overview';
    }
  }

  function goto(page) {
    const key = PAGE_META[page] ? page : 'overview';
    state.page = key;

    $$('.nav-item[data-page]').forEach((b) => {
      b.classList.toggle('active', b.dataset.page === key);
    });
    $$('.page').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `page-${key}`);
    });

    const title = $('#pageTitle');
    if (title) title.textContent = PAGE_META[key].title;
    setPageHint(key);

    const task = onPageEnter(key);
    if (task && typeof task.catch === 'function') {
      task.catch((e) => fail('加载页面', e));
    }
  }

  async function onPageEnter(key) {
    if (key === 'overview') return loadOverview();
    if (key === 'sms') return loadSms();
    if (key === 'accounts') {
      // 先安静拉一次任务表：行按钮的「同动作禁用」要靠它，晚到几百毫秒就会闪一下可点
      loadJobsQuiet();
      return loadAccounts();
    }
    if (key === 'tasks') return loadJobs();
    if (key === 'logs') return renderLogs();
    if (key === 'settings') {
      await loadConfig();
      return loadDeskSettings();
    }
    return undefined;
  }

  async function refreshCurrent() {
    const key = state.page;
    if (key === 'logs') return renderLogs();
    if (key === 'settings') {
      if (svcReady()) await loadConfig();
      return loadDeskSettings();
    }
    if (!svcReady()) {
      notReady();
      return undefined;
    }
    if (key === 'overview') return loadOverview();
    if (key === 'accounts') return loadAccounts();
    if (key === 'sms') return syncSms();
    if (key === 'tasks') return loadJobs();
    return undefined;
  }

  /* ================================================================== *
   * 概览页
   * ================================================================== */
  function indexEmails(list) {
    for (const a of list || []) {
      if (a && a.id) state.emailById.set(a.id, a.email || a.id);
    }
  }

  function statusSummary(byStatus) {
    const labels = state.statusLabels || STATUS_LABELS;
    const entries = Object.keys(byStatus || {})
      .map((k) => [k, Number(byStatus[k]) || 0])
      .filter(([, n]) => n > 0)
      .sort((a, b) => b[1] - a[1]);
    if (!entries.length) return '还没有账号';
    return entries
      .slice(0, 3)
      .map(([k, n]) => `${labels[k] || k} ${n}`)
      .join(' · ');
  }

  /** 母 / 子 / 未分组 / 超容：stats 有就用，没有就按 role 本地数 */
  function roleCounts() {
    const s = state.stats || {};
    const pick = (k) => (s[k] == null || s[k] === '' ? null : Number(s[k]));
    let masters = pick('masters');
    let children = pick('children');
    let standalone = pick('standalone');
    let over = pick('overCapacity');
    if (masters == null || children == null || standalone == null || over == null) {
      const list = state.ovAccounts && state.ovAccounts.length ? state.ovAccounts : state.accounts || [];
      let m = 0;
      let c = 0;
      let st = 0;
      let o = 0;
      for (const a of list) {
        if (!a) continue;
        if (a.role === 'master') m++;
        else if (a.role === 'child') c++;
        else st++;
        const slots = normSlots(a.slots);
        if (slots.overCapacity) o++;
      }
      if (masters == null) masters = m;
      if (children == null) children = c;
      if (standalone == null) standalone = st;
      if (over == null) over = o;
    }
    return { masters, children, standalone, overCapacity: over };
  }

  function overviewStatsLine() {
    const base = statusSummary((state.stats || {}).byStatus);
    const total = Number((state.stats || {}).total) || 0;
    if (!total && base === '还没有账号') return base;
    const r = roleCounts();
    const roleLine = `母 ${r.masters} / 子 ${r.children} / 未分组 ${r.standalone} / 超容 ${r.overCapacity}`;
    return base && base !== '还没有账号' ? `${base} · ${roleLine}` : roleLine;
  }

  async function loadOverview() {
    if (!svcReady()) {
      notReady();
      renderOverview();
      return undefined;
    }
    return once('overview', async () => {
      try {
        const [acc, cfg] = await Promise.all([
          api('GET', '/api/accounts'),
          api('GET', '/api/config').catch(() => null)
        ]);
        state.stats = (acc && acc.stats) || {};
        state.runtime = (acc && acc.runtime) || {};
        state.ovJobs = Array.isArray(acc && acc.jobs) ? acc.jobs : [];
        if (acc && Array.isArray(acc.accounts)) indexEmails(acc.accounts);
        state.ovAccounts = Array.isArray(acc && acc.accounts) ? acc.accounts : [];
        if (cfg) {
          state.config = cfg.config || {};
          state.meta = cfg.meta || {};
          if (cfg.meta && cfg.meta.statusLabels) {
            state.statusLabels = Object.assign({}, STATUS_LABELS, cfg.meta.statusLabels);
          }
        }
        renderOverview();
        setStLeft(`就绪 · ${state.stats.total || 0} 个账号`);
      } catch (e) {
        fail('加载概览', e);
      }
    });
  }

  function renderOverview() {
    const s = state.stats || {};
    const rt = state.runtime || {};
    const cfg = state.config || {};
    const meta = state.meta || {};
    const svc = state.svc || {};

    const ovState = $('#ovState');
    if (ovState) ovState.textContent = SVC_LABEL[svc.state] || '—';

    const ovUptime = $('#ovUptime');
    if (ovUptime) {
      const up = fmtUptime(svc.uptimeMs);
      ovUptime.textContent = up ? `已运行 ${up}` : svc.attached ? '接管已有实例' : '';
    }

    const ovAccounts = $('#ovAccounts');
    if (ovAccounts) ovAccounts.textContent = String(Number(s.total) || 0);

    const ovStatuses = $('#ovStatuses');
    if (ovStatuses) ovStatuses.textContent = overviewStatsLine();

    const ovLive = $('#ovLive');
    const live = meta.liveSessions != null ? Number(meta.liveSessions) || 0 : Number(rt.active) || 0;
    if (ovLive) ovLive.textContent = String(live);

    const ovRuntime = $('#ovRuntime');
    if (ovRuntime) {
      ovRuntime.textContent = `排队 ${Number(rt.queued) || 0} · 运行 ${Number(rt.active) || 0} · 完成 ${
        Number(rt.done) || 0
      } · 失败 ${Number(rt.failed) || 0}`;
    }

    const ovChrome = $('#ovChrome');
    if (ovChrome) {
      const major = meta.chromeMajor;
      ovChrome.textContent = major == null || major === '' ? '—' : String(major);
    }

    const ovMode = $('#ovMode');
    if (ovMode) {
      ovMode.textContent = `当前模式：${modeLabel(cfg.browserMode) || '—'} · ${cfg.headless ? 'headless' : '有头模式'}`;
    }

    const ovStealth = $('#ovStealth');
    if (ovStealth) {
      // 与 browser.js 的 useStealth 完全同一判定：缺省（键不在 / undefined / null）即视为开
      const on = cfg.stealth?.enabled !== false;
      ovStealth.textContent = `指纹注入：${on ? '开' : '关'}`;
      ovStealth.title = on ? '启动时注入 stealth.js 指纹脚本' : 'stealth.enabled=false：不注入指纹，纯原生浏览器';
    }

    renderOverviewJobs();
  }

  function renderOverviewJobs() {
    const tbody = $('#ovJobs tbody');
    if (!tbody) return;
    tbody.textContent = '';
    const jobs = (state.ovJobs || []).slice(0, 20);
    if (!jobs.length) {
      tbody.appendChild(el('tr', { class: 'empty' }, [el('td', { colspan: '5' }, '还没有任务记录')]));
      return;
    }
    const frag = document.createDocumentFragment();
    for (const j of jobs) {
      const email = state.emailById.get(j.accountId) || j.accountId || '—';
      const started = j.startedAt || j.createdAt;
      const dur = j.startedAt ? (j.endedAt || Date.now()) - j.startedAt : 0;
      frag.appendChild(
        el('tr', null, [
          el('td', { class: 'mono' }, fmtTime(started)),
          el('td', null, clip(email, 34)),
          el('td', null, [badgeNode(j.action || '—', 'dim')]),
          el('td', null, [badgeNode(JOB_LABEL[j.state] || j.state || '—', JOB_TONE[j.state] || 'dim')]),
          el('td', { class: 'mono' }, j.startedAt ? fmtDur(dur) : '—')
        ])
      );
    }
    tbody.appendChild(frag);
  }

  /* ================================================================== *
   * 账号页
   * ================================================================== */
  function fpFullText(fp) {
    if (!fp) return '';
    if (typeof fp === 'string') return fp;
    const parts = [fp.platform, fp.screen, fp.cores ? `${fp.cores}核` : '', fp.memory, fp.gpu];
    return parts.filter(Boolean).join(' · ');
  }

  function proxyCell(a) {
    const frag = document.createDocumentFragment();
    if (!a.proxy && !a.proxyMasked) {
      frag.appendChild(el('span', { class: 'hint' }, '直连'));
      return frag;
    }
    const masked = String(a.proxyMasked || a.proxy || '');
    frag.appendChild(el('div', { class: 'mono', title: String(a.proxy || '') }, masked));
    const info = a.proxyInfo;
    if (info && typeof info === 'object') {
      if (info.ok) {
        const geo = info.country ? ` (${info.country})` : '';
        frag.appendChild(badgeNode(`${info.exitIp || 'ok'}${geo}`, 'ok', { title: info.ms ? `${info.ms}ms` : '' }));
      } else {
        frag.appendChild(badgeNode('失败', 'bad', { title: info.error || '代理不可用' }));
      }
    }
    return frag;
  }

  /**
   * 一行账号。树形视图的差异（展开钮 / 缩进 / 角色 / 槽位 / 邀请状态 / 挂载动作）
   * 全部由 opts 控制，扁平视图传空对象即可保持老观感。
   */
  function accountRow(a, opts) {
    const o = opts || {};
    const checked = state.selected.has(a.id);
    const tone = STATUS_TONE[a.status] || 'dim';
    const labels = state.statusLabels || STATUS_LABELS;
    const statusLabel = a.statusLabel || labels[a.status] || a.status || '—';

    // role 明确存在（master/child/standalone）才启用母子号专属渲染；
    // 老数据 role 全缺失时 role === ''，按钮与槽位行为与改造前完全一致。
    const rawRole = a && a.role;
    let role = '';
    if (rawRole === 'master' || rawRole === 'child' || rawRole === 'standalone') role = rawRole;
    else if (o.isMaster) role = 'master';
    else if (o.isChild) role = 'child';

    const slots = role === 'master' ? normSlots(o.slots != null ? o.slots : a.slots) : null;
    const invite = String((a && a.inviteState) || '').toLowerCase();

    // —— 邮箱列 ——
    const emailCell = el('td');
    if (o.indent) emailCell.style.paddingLeft = '22px';
    if (o.expander) {
      emailCell.appendChild(
        el(
          'button',
          { class: 'mini', type: 'button', 'data-expand': a.id, title: o.expanded ? '收起子号' : '展开子号' },
          o.expanded ? '▾' : '▸'
        )
      );
      emailCell.appendChild(document.createTextNode(' '));
    } else if (o.isChild) {
      emailCell.appendChild(el('span', { class: 'hint' }, '└ '));
    }
    emailCell.appendChild(
      el(
        o.isMaster ? 'b' : 'div',
        {
          class: 'email link',
          'data-detail': a.id || '',
          title: `查看详情：${String(a.email || a.id || '')}`,
          style: { cursor: 'pointer', textDecoration: 'underline dotted' }
        },
        a.email || a.id || '—'
      )
    );

    if (o.isMaster) emailCell.appendChild(badgeNode('母号', 'live', { title: '母号：可挂载子号' }));
    else if (o.isChild) emailCell.appendChild(badgeNode('子号', 'dim'));
    else if (o.isStandalone) emailCell.appendChild(badgeNode('未分组', 'dim', { title: '尚未挂载到任何母号' }));

    if (slots) {
      const used = slots.used;
      const cap = slots.capacity;
      const over = slots.overCapacity;
      const label = cap > 0 ? `${used}/${cap}${over ? ' 超容' : ''}` : `${used}/—`;
      emailCell.appendChild(
        badgeNode(label, cap <= 0 ? 'dim' : over ? 'bad' : 'ok', {
          title: cap > 0
            ? `槽位 ${used}/${cap} · 空闲 ${slots.free}${over ? '（超容）' : ''}`
            : '容量未配置',
          dataset: { slots: '1' },
          style: over ? { background: 'rgba(255,93,93,.22)', borderColor: 'rgba(255,93,93,.55)', color: '#ffd2d2' } : null
        })
      );
    }

    if (role === 'child') {
      if (invite) {
        emailCell.appendChild(
          badgeNode(INVITE_LABEL[invite] || invite, INVITE_TONE[invite] || 'dim', { dataset: { invite } })
        );
      }
      if (a.parentEmail) emailCell.appendChild(el('div', { class: 'hint' }, `↑ ${a.parentEmail}`));
    }
    if (a.label) emailCell.appendChild(el('div', { class: 'hint' }, a.label));
    if (Array.isArray(a.tags) && a.tags.length) emailCell.appendChild(el('div', { class: 'hint' }, a.tags.join(' · ')));

    // —— 状态列 ——
    const statusCell = el('td', null, [badgeNode(statusLabel, tone, { title: a.statusDetail || '' })]);
    // 2FA 实时代码：只在账号有 totp 时显示，点击复制；每 10 秒由 refreshTotpVisible 刷新
    if (a.hasTotp) {
      statusCell.appendChild(
        el(
          'button',
          {
            class: 'badge dim',
            type: 'button',
            'data-totp': a.id,
            title: '点击复制 2FA 验证码',
            style: 'margin-left:4px;cursor:pointer;border:0;font-family:ui-monospace,Consolas,monospace'
          },
          '···'
        )
      );
    }
    if (a.live) statusCell.appendChild(badgeNode(a.liveKind || '运行中', 'live', { title: '有运行中的浏览器实例' }));

    // —— 时区 / 语言 ——
    const tzCell = el('td', null, [el('span', { class: 'mono' }, a.timezone || '—')]);
    if (a.locale) tzCell.appendChild(el('div', { class: 'hint' }, a.locale));

    // —— 代理 / 指纹 / 最近动作 ——
    const proxyTd = el('td');
    proxyTd.appendChild(proxyCell(a));

    const fp = fpFullText(a.fingerprint);
    const fpTd = el('td', null, [fp ? el('span', { class: 'mono', title: fp }, clip(fp, 40)) : el('span', { class: 'hint' }, '—')]);

    const h = Array.isArray(a.history) && a.history.length ? a.history[0] : null;
    const histTd = el('td');
    if (h) {
      histTd.appendChild(badgeNode(h.action || '—', h.ok ? 'ok' : 'bad', { title: h.detail || '' }));
      histTd.appendChild(document.createTextNode(' '));
      histTd.appendChild(el('span', { class: 'hint' }, fmtTime(h.ts)));
    } else {
      histTd.appendChild(el('span', { class: 'hint' }, '—'));
    }

    // —— 操作组：主区固定 3 个按钮，「⋯」里收全部次级动作 ——
    const acts = el('div', { class: 'acts' });

    /** 动作在当前行是否可用（角色裁剪规则集中在这里） */
    const canDo = (act) => {
      if (act === 'family') return role === 'master' || role === '';
      if (act === 'familyaccept') return role === 'child';
      if (act === 'qrdowngrade') return role === 'child' || role === 'master';
      // warmup / 其余动作：母号、子号、未分组都显示
      return true;
    };

    const busy = busyActionsOf(a.id);
    // 浏览器开/关互斥：有实例只给「关闭」，没实例只给「启动」，不并列两个
    const primaries = a.live ? ['close', 'chain'] : ['launch', 'chain'];

    for (const act of primaries) {
      const label = act === 'launch' && a.status === 'logged_in' ? '登录' : rowActionLabel(act);
      const realAct = act === 'launch' && a.status === 'logged_in' ? 'login' : act;
      const props = { type: 'button', 'data-act': realAct, 'data-id': a.id, class: act === 'close' ? 'danger' : null };
      if (realAct === 'close') props.class = 'danger';
      // 已有同动作在排队/执行 → 直接禁用，避免连点排出第二条（服务端还有 409 兜底）
      if (busy.has(realAct)) {
        props.disabled = true;
        props.title = '已有相同任务在排队/执行';
      }
      acts.appendChild(el('button', props, label));
    }

    // 「⋯」菜单：一个按钮 + 一个挂到 body 的浮层（同一时间只开一个）
    acts.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: 'mini more',
          'data-more': a.id,
          title: '更多操作',
          'aria-haspopup': 'true',
          'aria-expanded': 'false'
        },
        '⋯'
      )
    );

    // 菜单可选项记录在侧（浮层打开时才建 DOM，避免每行都挂一个隐藏节点）
    rowMenuStore.set(a.id, {
      role,
      invite,
      slots,
      busy,
      items: ROW_MENU_BROWSER.concat(ROW_MENU_ADMIN, role === 'master' ? ROW_MENU_FAMILY : []).filter(canDo)
    });

    // 母号专属的「挂载子号 / 解除全部子号」也进「⋯」菜单的「母子号」组，
    // 行上永远只有 3 个主按钮（launch/link/close），不会再出现一竖列。

    return el(
      'tr',
      {
        'data-id': a.id || '',
        'data-role': o.isMaster ? 'master' : o.isChild ? 'child' : 'standalone',
        'data-parent': a.parentId || null
      },
      [
        el('td', { class: 'c-check' }, [el('input', { type: 'checkbox', 'data-check': a.id || '', checked })]),
        emailCell,
        statusCell,
        tzCell,
        proxyTd,
        fpTd,
        histTd,
        el('td', { class: 'c-act' }, [acts])
      ]
    );
  }

  function emptyTip() {
    return state.filter || state.q ? '没有匹配的账号，换个筛选试试' : '还没有账号，点右上角「导入账号」开始';
  }

  /* ================================================================== *
   * 行操作「⋯」菜单（绝对定位浮层，复用 modal 的观感）
   * ================================================================== */
  const ROWMENU_STYLE = {
    position: 'fixed',
    zIndex: '80',
    minWidth: '176px',
    padding: '6px',
    borderRadius: '10px',
    background: '#1b1f27',
    border: '1px solid rgba(255,255,255,.14)',
    boxShadow: '0 12px 32px rgba(0,0,0,.55)',
    display: 'flex',
    flexDirection: 'column',
    gap: '2px'
  };

  function closeRowMenu() {
    if (rowMenuEl) {
      rowMenuEl.remove();
      rowMenuEl = null;
    }
    $$('button[data-more]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
  }

  function openRowMenu(btn) {
    if (!btn) return;
    const id = btn.dataset.more;
    const model = rowMenuStore.get(id) || { role: '', invite: '', items: [] };
    const busy = model.busy instanceof Set ? model.busy : new Set();
    closeRowMenu();

    const menu = el('div', { class: 'rowmenu', id: 'accRowMenu', role: 'menu', 'aria-label': '更多操作', style: ROWMENU_STYLE });
    menu.appendChild(
      el('div', { class: 'hint', style: { padding: '2px 8px 6px', fontSize: '11px' } }, state.emailById.get(id) || id || '')
    );

    const groups = [
      { title: '浏览器', acts: ROW_MENU_BROWSER },
      { title: '管理', acts: ROW_MENU_ADMIN },
      { title: '母子号', acts: ROW_MENU_FAMILY }
    ];
    for (const g of groups) {
      const acts = g.acts.filter((act) => model.items.includes(act));
      if (!acts.length) continue;
      menu.appendChild(
        el('div', { class: 'rowmenu-title', style: { padding: '4px 8px 2px', fontSize: '11px', opacity: '.55' } }, g.title)
      );
      for (const act of acts) {
        const props = {
          type: 'button',
          role: 'menuitem',
          class: `rowmenu-item ${act === 'reset-profile' || act === 'release' ? 'danger' : ''}`,
          'data-act': act,
          'data-id': id,
          style: {
            textAlign: 'left',
            padding: '6px 8px',
            borderRadius: '7px',
            border: '0',
            background: 'transparent',
            color: act === 'reset-profile' || act === 'release' ? '#ff9d9d' : 'inherit',
            fontSize: '12px',
            cursor: 'pointer'
          }
        };
        if (act === 'familyaccept' && model.invite === 'joined') {
          props.disabled = true;
          props.title = '已加入家庭';
        }
        if (act === 'adopt') {
          const slots = model.slots ? normSlots(model.slots) : null;
          props.title = '把未分组账号挂到该母号下';
          if (slots && slots.free === 0) {
            props.disabled = true;
            props.title = slots.overCapacity
              ? `已超容 ${slots.used}/${slots.capacity}`
              : `槽位已满 ${slots.used}/${slots.capacity}`;
          }
        }
        if (act === 'release') props.title = '解除该母号下全部子号';
        // 同动作已在排队/执行：禁用并说明（服务端 409 是兜底，这里先挡住连点）
        if (busy.has(act)) {
          props.disabled = true;
          props.title = '已有相同任务在排队/执行';
        }
        menu.appendChild(el('button', props, rowActionLabel(act)));
      }
    }

    document.body.appendChild(menu);
    // 贴按钮下方，超出视口就翻到上方 / 左侧夹紧
    const r = btn.getBoundingClientRect();
    const mw = menu.offsetWidth || 190;
    const mh = menu.offsetHeight || 240;
    const left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
    let top = r.bottom + 6;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    btn.setAttribute('aria-expanded', 'true');
    rowMenuEl = menu;

    menu.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-act]');
      if (!b || b.disabled) return;
      e.preventDefault();
      e.stopPropagation();
      const act = b.dataset.act;
      const aid = b.dataset.id;
      closeRowMenu();
      if (act === 'set-browser') {
        openBrowserChooser(aid);
        return;
      }
      if (act === 'reset-profile') {
        resetProfile(aid);
        return;
      }
      if (act === 'adopt') {
        openAdoptPanel(aid);
        return;
      }
      if (act === 'release') {
        releaseChildren(aid);
        return;
      }
      runAccountAction(aid, act);
    });
  }

  /* ================================================================== *
   * 单账号浏览器覆盖（'') = 跟随全局 / chrome / edge）
   * ================================================================== */
  const ACCOUNT_BROWSER_OPTIONS = [
    ['', '跟随全局'],
    ['chrome', 'Chrome'],
    ['edge', 'Edge']
  ];

  function closeBrowserChooser() {
    const pop = $('#accBrowserPop');
    if (pop) pop.remove();
  }

  function openBrowserChooser(accountId) {
    if (!accountId) return;
    closeBrowserChooser();
    const acc = (state.accounts || []).find((x) => x && x.id === accountId) || { id: accountId };
    const cur = String(acc.browser || '');

    const card = el('div', { class: 'modal-card', style: { width: 'min(400px, 92vw)' } });
    card.appendChild(
      el('div', { class: 'modal-head' }, [
        el('h3', null, `切浏览器 · ${acc.email || accountId}`),
        el('button', { class: 'x', type: 'button', 'data-browser-close': '1', title: '关闭' }, '✕')
      ])
    );
    card.appendChild(el('p', { class: 'hint' }, '该账号单独覆盖全局 browserMode；「跟随全局」= 用设置页里的浏览器模式。'));
    for (const [value, text] of ACCOUNT_BROWSER_OPTIONS) {
      const on = value === cur;
      card.appendChild(
        el(
          'button',
          {
            type: 'button',
            class: `btn ${on ? '' : 'ghost'}`,
            'data-browser-pick': value,
            'data-browser-id': accountId,
            style: { display: 'block', width: '100%', marginBottom: '6px', textAlign: 'left' }
          },
          `${text}${on ? ' ✓（当前）' : ''}`
        )
      );
    }
    card.appendChild(
      el('div', { class: 'modal-foot' }, [
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn ghost', type: 'button', 'data-browser-close': '1' }, '取消')
      ])
    );

    const pop = el('div', { class: 'modal', id: 'accBrowserPop' }, [card]);
    document.body.appendChild(pop);
    pop.addEventListener('click', (e) => {
      if (e.target === pop || e.target.closest('[data-browser-close]')) {
        closeBrowserChooser();
        return;
      }
      const pick = e.target.closest('[data-browser-pick]');
      if (!pick) return;
      patchBrowser(pick.dataset.browserId, pick.dataset.browserPick);
    });
  }

  async function patchBrowser(accountId, browser) {
    const acc = (state.accounts || []).find((x) => x && x.id === accountId);
    const who = acc ? acc.email || acc.id : accountId;
    const value = String(browser == null ? '' : browser);
    try {
      const data = await api('PATCH', `/api/accounts/${encodeURIComponent(accountId)}`, { browser: value });
      if (data && data.ok === false) throw bodyError(data, '切换浏览器失败');
      if (data && data.account) {
        const i = state.accounts.findIndex((x) => x && x.id === accountId);
        if (i >= 0) state.accounts[i] = Object.assign({}, state.accounts[i], data.account);
      }
      closeBrowserChooser();
      const label = (ACCOUNT_BROWSER_OPTIONS.find((o) => o[0] === value) || ['', value])[1];
      toast(`${who} → ${label}`, 'ok');
      setStLeft(`${who} 浏览器覆盖 = ${value || '跟随全局'}`);
      await loadAccounts();
    } catch (e) {
      fail('切换浏览器', e);
    }
  }

  /* ================================================================== *
   * 清 profile（不可逆；二次 confirm 带当前大小）
   * ================================================================== */
  async function resetProfile(accountId) {
    if (!accountId) return;
    const acc = (state.accounts || []).find((x) => x && x.id === accountId) || { id: accountId };
    const who = acc.email || accountId;

    let bytes = Number(acc.profileBytes) || 0;
    let files = 0;
    let pathText = '';
    try {
      const st = await api('GET', `/api/accounts/${encodeURIComponent(accountId)}/profile`);
      bytes = Number(st && st.bytes) || bytes;
      files = Number(st && st.files) || 0;
      pathText = String((st && st.path) || '');
    } catch (e) {
      // 读不到大小不该挡住确认框，只是文案里少一个数字
      setStLeft(`读取 profile 大小失败：${(e && e.message) || e}`);
    }

    const lines = [
      `清空 ${who} 的 profile 目录？`,
      `当前大小：${fmtBytes(bytes)}（${files} 个文件）`,
      pathText ? `路径：${pathText}` : '',
      '',
      '不可撤销：Cookie、登录态、缓存全部删除；账号记录与配置保留。',
      '需要重新登录才能恢复。'
    ].filter(Boolean);
    if (!window.confirm(lines.join('\n'))) return undefined;

    try {
      const data = await api('POST', `/api/accounts/${encodeURIComponent(accountId)}/profile/reset`, {});
      if (data && data.ok === false) throw bodyError(data, '清 profile 失败');
      const freed = Number(data && data.freedBytes) || 0;
      profileBytesById.set(accountId, 0);
      toast(`${who} profile 已清空，释放 ${fmtBytes(freed)}`, 'ok');
      setStLeft(`${who} profile 已重置（释放 ${fmtBytes(freed)}）`);
      await loadAccounts();
    } catch (e) {
      fail('清 profile', e);
    }
    return undefined;
  }

  /* ================================================================== *
   * 账号详情抽屉（右侧 420px）
   * ================================================================== */
  const DRAWER_WIDTH = 420;

  function closeAccountDrawer() {
    const d = $('#accDrawer');
    if (d) d.remove();
    const m = $('#accDrawerMask');
    if (m) m.remove();
  }

  /** 一段「标题 + 若干键值行」 */
  function drawerSection(title, rows) {
    const box = el('div', { style: { marginBottom: '14px' } });
    box.appendChild(
      el('div', { style: { fontSize: '11px', letterSpacing: '.08em', opacity: '.6', marginBottom: '6px' } }, title)
    );
    const body = el('div', { style: { display: 'flex', flexDirection: 'column', gap: '4px' } });
    for (const [k, v, mono] of rows) {
      const line = el('div', { style: { display: 'flex', gap: '8px', alignItems: 'flex-start', fontSize: '12px' } });
      line.appendChild(el('span', { style: { flex: '0 0 96px', opacity: '.6' } }, k));
      line.appendChild(
        el(
          'span',
          {
            class: mono ? 'mono' : '',
            style: { flex: '1 1 auto', wordBreak: 'break-all', whiteSpace: 'pre-wrap' }
          },
          v == null || v === '' ? '—' : String(v)
        )
      );
      body.appendChild(line);
    }
    box.appendChild(body);
    return box;
  }

  function drawerSummaryText(a) {
    const fp = (a && a.fingerprint) || {};
    return [
      `email: ${a.email || ''}`,
      `status: ${a.statusLabel || a.status || ''}`,
      `ua: ${fp.ua || ''}`,
      `platform: ${fp.platform || ''}`,
      `timezone: ${fp.timezone || ''}${fp.timezoneSource ? ` (${fp.timezoneSource})` : ''}`,
      `screen: ${fp.screen || ''} viewport: ${fp.viewport || ''}`,
      `cores: ${fp.cores == null ? '' : fp.cores} memory: ${fp.memory || ''}`,
      `webgl: ${fp.gpu || ''}`,
      `canvasSeed: ${fp.canvasSeed || ''}`
    ].join('\n');
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text));
        return true;
      }
    } catch {
      /* 落到 execCommand */
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = String(text);
      ta.setAttribute('readonly', 'readonly');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return Boolean(ok);
    } catch {
      return false;
    }
  }

  async function openAccountDrawer(accountId) {
    if (!accountId) return;
    closeAccountDrawer();
    // 设置页的「当前账号 profile 大小」跟着详情走
    state.lastProfileId = accountId;
    const cached = (state.accounts || []).find((x) => x && x.id === accountId) || null;

    const mask = el('div', {
      id: 'accDrawerMask',
      style: { position: 'fixed', inset: '0', background: 'rgba(0,0,0,.45)', zIndex: '70' }
    });
    const drawer = el('div', {
      class: 'drawer',
      id: 'accDrawer',
      'data-account': accountId,
      style: {
        position: 'fixed',
        top: '0',
        right: '0',
        bottom: '0',
        width: `${DRAWER_WIDTH}px`,
        maxWidth: '96vw',
        zIndex: '71',
        background: '#151920',
        borderLeft: '1px solid rgba(255,255,255,.14)',
        boxShadow: '-16px 0 40px rgba(0,0,0,.5)',
        display: 'flex',
        flexDirection: 'column'
      }
    });

    const head = el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '12px 14px',
        borderBottom: '1px solid rgba(255,255,255,.1)'
      }
    });
    head.appendChild(
      el('b', { class: 'email', style: { flex: '1 1 auto', wordBreak: 'break-all', fontSize: '13px' } }, cached ? cached.email || accountId : accountId)
    );
    head.appendChild(el('button', { class: 'x', type: 'button', 'data-drawer-close': '1', title: '关闭' }, '✕'));
    drawer.appendChild(head);

    const body = el('div', { style: { flex: '1 1 auto', overflow: 'auto', padding: '14px' } });
    body.appendChild(el('div', { class: 'hint', id: 'accDrawerBody', style: { fontSize: '12px' } }, '加载中…'));
    drawer.appendChild(body);

    const foot = el('div', {
      id: 'accDrawerFoot',
      style: {
        display: 'flex',
        gap: '8px',
        padding: '10px 14px',
        borderTop: '1px solid rgba(255,255,255,.1)'
      }
    });
    drawer.appendChild(foot);

    document.body.appendChild(mask);
    document.body.appendChild(drawer);
    mask.addEventListener('click', () => closeAccountDrawer());
    drawer.addEventListener('click', (e) => {
      if (e.target.closest('[data-drawer-close]')) {
        closeAccountDrawer();
        return;
      }
      const clr = e.target.closest('[data-drawer-reset]');
      if (clr) {
        resetProfile(clr.dataset.drawerReset);
        return;
      }
      const cp = e.target.closest('[data-drawer-copy]');
      if (cp) {
        copyText(cp.dataset.drawerCopy).then((ok) => toast(ok ? '指纹摘要已复制' : '复制失败', ok ? 'ok' : 'bad'));
        return;
      }
      // 归属编辑：角色 / 母号 / 分组
      const sv = e.target.closest('[data-drawer-save]');
      if (sv) {
        const id = sv.dataset.drawerSave;
        const roleEl = $('#accDrawerBody [data-drawer-role]');
        const parentEl = $('#accDrawerBody [data-drawer-parent]');
        const groupEl = $('#accDrawerBody [data-drawer-group]');
        const body = { role: roleEl ? roleEl.value : '' };
        if (parentEl) body.parentEmail = parentEl.value.trim();
        if (groupEl) body.groupKey = groupEl.value.trim();
        sv.disabled = true;
        api('PATCH', `/api/accounts/${encodeURIComponent(id)}`, body)
          .then((r) => {
            if (r && r.ok === false) throw new Error(r.error || '保存失败');
            toast('归属已保存', 'ok');
            loadAccounts();
            closeAccountDrawer();
            return openAccountDrawer(id);
          })
          .catch((err) => fail('保存归属', err))
          .finally(() => {
            sv.disabled = false;
          });
        return;
      }
      const op = e.target.closest('[data-drawer-open]');
      if (op) {
        window.desk
          .shell('openPath', op.dataset.drawerOpen)
          .then(() => toast(`已请求打开 ${op.dataset.drawerOpen}`, 'ok'))
          .catch((err) => fail('打开 profile 目录', err));
      }
    });

    let full = cached;
    let prof = null;
    try {
      const data = await api('GET', `/api/accounts/${encodeURIComponent(accountId)}`);
      if (data && data.account) full = Object.assign({}, cached || {}, data.account, { profileBytes: data.profileBytes });
    } catch (e) {
      setStLeft(`读取账号详情失败：${(e && e.message) || e}`);
    }
    try {
      prof = await api('GET', `/api/accounts/${encodeURIComponent(accountId)}/profile`);
      if (prof) profileBytesById.set(accountId, Number(prof.bytes) || 0);
    } catch (e) {
      prof = null;
      setStLeft(`读取 profile 信息失败：${(e && e.message) || e}`);
    }

    const host = $('#accDrawerBody');
    if (!host || !full) return;
    host.textContent = '';
    host.classList.remove('hint');

    const fp = full.fingerprint || {};
    const pInfo = full.proxyInfo || {};
    const stats4 = full.stats || {};
    const bytes = prof ? Number(prof.bytes) || 0 : Number(full.profileBytes) || 0;

    // 1) 身份
    host.appendChild(
      drawerSection('账号', [
        ['邮箱', full.email || '—', true],
        ['label', full.label || '—'],
        ['tags', Array.isArray(full.tags) && full.tags.length ? full.tags.join(' · ') : '—'],
        ['role', full.role || '—'],
        ['browser', full.browser ? full.browser : '跟随全局']
      ])
    );
    // 1.5) 归属编辑：角色 / 母号 / 分组，改完立刻 PATCH，不用离开抽屉
    const roleSel = el('select', { class: 'select', 'data-drawer-role': '1', style: 'min-width:88px' }, [
      el('option', { value: 'master' }, '母号'),
      el('option', { value: 'child' }, '子号'),
      el('option', { value: 'standalone' }, '独立')
    ]);
    roleSel.value = ['master', 'child', 'standalone'].includes(full.role) ? full.role : 'standalone';
    const parentInput = el('input', {
      class: 'search',
      'data-drawer-parent': '1',
      placeholder: '母号邮箱',
      value: full.parentEmail || ''
    });
    const groupInput = el('input', {
      class: 'search',
      'data-drawer-group': '1',
      placeholder: '留空 = 不分组',
      value: full.groupKey || ''
    });
    host.appendChild(
      el('div', { style: { marginBottom: '14px' } }, [
        el('div', { style: { fontSize: '11px', letterSpacing: '.08em', opacity: '.6', marginBottom: '6px' } }, '归属编辑'),
        el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' } }, [
          el('label', { class: 'mini-field' }, ['角色', roleSel]),
          el('label', { class: 'mini-field' }, ['母号', parentInput]),
          el('label', { class: 'mini-field' }, ['分组', groupInput]),
          el(
            'button',
            {
              class: 'mini',
              type: 'button',
              'data-drawer-save': full.id,
              title: '写入 role / parentEmail / groupKey'
            },
            '保存归属'
          )
        ])
      ])
    );

    // 2) 状态
    host.appendChild(
      drawerSection('状态', [
        ['status', `${full.statusLabel || full.status || '—'}（${full.status || ''}）`],
        ['detail', full.statusDetail || '—'],
        ['lastLogin', fmtTime(full.lastLoginAt)],
        ['lastCheck', fmtTime(full.lastCheckAt)]
      ])
    );
    // 3) 指纹
    host.appendChild(
      drawerSection('指纹', [
        ['UA', fp.ua || '—', true],
        ['platform', fp.platform || '—'],
        ['languages', fp.languages || fp.locale || '—'],
        ['timezone', `${fp.timezone || '—'}${fp.timezoneSource ? ` ← ${fp.timezoneSource}` : ''}`],
        ['screen', fp.screen || '—'],
        ['viewport', fp.viewport || '—'],
        ['outer', fp.outer || '—'],
        ['cores', fp.cores == null ? '—' : fp.cores],
        ['memory', fp.memory || '—'],
        ['WebGL', fp.gpu || '—'],
        ['canvas', fp.canvasSeed == null ? '—' : fp.canvasSeed]
      ])
    );
    // 4) 代理
    host.appendChild(
      drawerSection('代理', [
        ['proxy', full.proxyMasked || '直连'],
        ['exitIp', pInfo.exitIp || '—'],
        ['country', pInfo.country || '—'],
        ['timezone', pInfo.timezone || '—'],
        ['ms', pInfo.ms == null ? '—' : `${pInfo.ms}ms`],
        ['checkedAt', fmtTime(pInfo.checkedAt)]
      ])
    );
    // 5) 统计
    host.appendChild(
      drawerSection('统计', [
        ['loginOk', stats4.loginOk == null ? 0 : stats4.loginOk],
        ['loginFail', stats4.loginFail == null ? 0 : stats4.loginFail],
        ['familySent', stats4.familySent == null ? 0 : stats4.familySent],
        ['paymentsClosed', stats4.paymentsClosed == null ? 0 : stats4.paymentsClosed]
      ])
    );
    // 6) profile
    const profBox = drawerSection('profile 目录', [
      ['大小', `${fmtBytes(bytes)}（${prof ? Number(prof.files) || 0 : 0} 个文件）`],
      ['path', (prof && prof.path) || '—', true],
      ['exists', prof ? (prof.exists ? '是' : '否') : '未知']
    ]);
    profBox.appendChild(
      el(
        'button',
        {
          type: 'button',
          class: 'btn ghost',
          'data-drawer-reset': accountId,
          style: { marginTop: '8px' }
        },
        `清 profile（${fmtBytes(bytes)}）`
      )
    );
    host.appendChild(profBox);
    // 7) 历史
    const hist = Array.isArray(full.history) ? full.history.slice(0, 10) : [];
    const histBox = el('div', { style: { marginBottom: '14px' } });
    histBox.appendChild(el('div', { style: { fontSize: '11px', opacity: '.6', marginBottom: '6px' } }, '最近动作'));
    if (!hist.length) histBox.appendChild(el('div', { class: 'hint', style: { fontSize: '12px' } }, '还没有历史记录'));
    for (const h of hist) {
      histBox.appendChild(
        el('div', { style: { display: 'flex', gap: '8px', fontSize: '12px', padding: '2px 0' } }, [
          el('span', { class: 'mono', style: { flex: '0 0 auto', opacity: '.7' } }, fmtTime(h.ts)),
          el('span', { style: { flex: '0 0 auto' } }, h.action || '—'),
          badgeNode(h.ok ? 'ok' : 'fail', h.ok ? 'ok' : 'bad'),
          el('span', { class: 'hint', style: { flex: '1 1 auto', wordBreak: 'break-all' } }, clip(h.detail || '', 80))
        ])
      );
    }
    host.appendChild(histBox);

    // 底部按钮
    const footBox = $('#accDrawerFoot');
    if (footBox) {
      footBox.textContent = '';
      footBox.appendChild(
        el('button', { class: 'btn ghost', type: 'button', 'data-drawer-copy': drawerSummaryText(full) }, '复制指纹摘要')
      );
      const path = (prof && prof.path) || '';
      const openBtn = el('button', { class: 'btn ghost', type: 'button', 'data-drawer-open': path, title: path }, '打开 profile 目录');
      if (!path) openBtn.disabled = true;
      footBox.appendChild(openBtn);
    }
  }

  function emptyRow(cols, tip) {
    return el('tr', { class: 'empty' }, [el('td', { colspan: String(cols) }, tip || emptyTip())]);
  }

  /* ================================================================== *
   * 账号页原生化面板功能：统计条 / 右栏任务与日志 / 2FA 码 / 批量 / QR 开关
   * ------------------------------------------------------------------
   * 这一组替代了原来「网页面板」那个 webview：同样的数据源（/api/accounts 的
   * stats、/api/jobs、onLog 流），但用原生 DOM 渲染，不再嵌一个网页。
   * ================================================================== */

  /** 顶部统计条：11 个 chip，数据来自 state.stats + state.runtime */
  function renderStatBar() {
    const box = $('#statBar');
    if (!box) return;
    const s = state.stats || {};
    const rt = state.runtime || {};
    const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const chips = [
      ['账号', n(s.total)],
      ['已登录', n(s.loggedIn)],
      ['有代理', n(s.withProxy)],
      ['邀请成功', n(s.familySent)],
      ['支付关闭', n(s.paymentsClosed)],
      ['母号', n(s.masters)],
      ['子号', n(s.children)],
      ['未分组', n(s.standalone)],
      ['超容', n(s.overCapacity), n(s.overCapacity) > 0],
      ['运行中', n(rt.active)],
      ['排队', n(rt.queued)]
    ];
    box.replaceChildren();
    for (const [label, val, bad] of chips) {
      box.appendChild(el('span', { class: `badge ${bad ? 'bad' : 'dim'}`, title: label }, `${label} ${val}`));
    }
  }

  /** 刷新当前可见行的 2FA 码（一次最多并发 3 个请求，避免打爆服务） */
  async function refreshTotpVisible() {
    if (!svcReady()) return;
    const btns = $$('#tblAccounts button[data-totp]');
    if (!btns || !btns.length) return;
    for (const btn of btns.slice(0, 3)) {
      const id = btn.getAttribute('data-totp');
      if (!id) continue;
      try {
        const r = await api('GET', `/api/accounts/${id}/totp`);
        if (r && r.ok && r.code) {
          const left = Number(r.remaining) || 0;
          btn.textContent = r.code;
          btn.className = left < 5 ? 'badge warn' : 'badge dim';
          btn.dataset.code = r.code;
          btn.title = `点击复制 ${r.code}（剩 ${left}s，mode=${r.mode || '?'}）`;
        } else {
          btn.textContent = '---';
          btn.className = 'badge dim';
          btn.title = '该账号没有可用 2FA 密钥';
        }
      } catch {
        btn.textContent = '---';
      }
    }
  }

  let totpTimer = null;
  function startTotpTimer() {
    if (totpTimer) return;
    totpTimer = setInterval(() => {
      if (document.hidden || state.page !== 'accounts') return;
      refreshTotpVisible();
    }, 10000);
  }

  /** 点击 2FA 徽章复制码 */
  function bindTotpCopy() {
    const tbl = $('#tblAccounts');
    if (!tbl) return;
    tbl.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-totp]');
      if (!b) return;
      const code = b.dataset.code;
      if (!code) return;
      const done = () => toast(`已复制 ${code}`, 'ok');
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(done).catch(() => toast(code, 'ok'));
      } else {
        toast(code, 'ok');
      }
    });
  }

  /** 右栏任务队列：最近 8 条 + 完成/失败计数 */
  function renderSideJobs() {
    const box = $('#sideJobs');
    const hint = $('#sideJobsHint');
    if (!box) return;
    const all = state.jobs || [];
    const done = all.filter((j) => j.state === 'done').length;
    const failed = all.filter((j) => j.state === 'failed').length;
    if (hint) hint.textContent = `完成 ${done} · 失败 ${failed}`;
    box.replaceChildren();
    const recent = all.slice(-8).reverse();
    if (!recent.length) {
      box.appendChild(el('div', { class: 'hint' }, '暂无任务'));
      return;
    }
    for (const j of recent) {
      const tone = JOB_TONE[j.state] || 'dim';
      box.appendChild(
        el('div', { style: 'display:flex;gap:6px;align-items:center;padding:2px 0' }, [
          badgeNode(JOB_LABEL[j.state] || j.state || '?', tone),
          el('span', { class: 'mono' }, `${j.action || '—'} · ${state.emailById.get(j.accountId) || j.accountId || ''}`)
        ])
      );
    }
  }

  /** 右栏运行日志：环形缓冲 12 行 */
  function appendSideLog(entry) {
    const pre = $('#sideLogs');
    if (!pre) return;
    const line = typeof entry === 'string' ? entry : (entry && (entry.line || entry.msg)) || '';
    if (!line) return;
    state.sideLogs = (state.sideLogs || []).concat([String(line)]).slice(-12);
    pre.textContent = state.sideLogs.join('\n');
    pre.scrollTop = pre.scrollHeight;
  }

  /** 批量按钮组：对勾选（无勾选则对当前筛选）执行 /api/batch */
  function bindBatchBar() {
    const bar = $('#batchBar');
    if (!bar) return;
    bar.addEventListener('click', async (e) => {
      const btn = e.target.closest('button[data-batch-act]');
      if (!btn) return;
      const action = btn.getAttribute('data-batch-act');
      if (!action) return;
      const ids = [...state.selected];
      const body = { action };
      if (ids.length) body.ids = ids;
      else {
        if (state.filter) body.status = state.filter;
        if (state.q) body.q = state.q;
      }
      const count = ids.length || state.accounts.length;
      if (!count) return toast('没有可执行的账号', 'bad');
      if (!window.confirm(`将对 ${count} 个账号执行「${action}」，继续？`)) return;
      btn.disabled = true;
      try {
        const r = await api('POST', '/api/batch', body);
        const n = (r && r.queued) || 0;
        toast(`已排队 ${n} 个`, 'ok');
        const hint = $('#batchHint');
        if (hint) hint.textContent = `上次：${action} → 排队 ${n}`;
        loadJobsQuiet();
      } catch (err) {
        fail(`批量 ${action}`, err);
      } finally {
        btn.disabled = false;
      }
    });
  }

  /** QR 降级热开关：回填 /api/config，切换即 PATCH（服务端 reloadConfig 热生效） */
  async function bindQrToggle() {
    const cb = $('#setQrDowngrade');
    const hint = $('#qrHint');
    if (!cb) return;
    const paint = (on) => {
      if (hint) hint.textContent = on ? '开 · 会临时改 UA 为 iPad' : '关 · 只记状态不降级';
    };
    try {
      const cfg = await api('GET', '/api/config');
      const on = Boolean(cfg && cfg.config && cfg.config.login && cfg.config.login.qrDowngrade && cfg.config.login.qrDowngrade.enabled);
      cb.checked = on;
      paint(on);
    } catch {
      paint(false);
    }
    cb.addEventListener('change', async () => {
      if (cb.checked && !window.confirm('开启后撞到二维码会自动降级成短信验证，期间会把浏览器 UA 临时改成 iPad。继续？')) {
        cb.checked = false;
        paint(false);
        return;
      }
      try {
        await api('PATCH', '/api/config', { login: { qrDowngrade: { enabled: cb.checked } } });
        paint(cb.checked);
        toast(`QR 降级已${cb.checked ? '开启' : '关闭'}`, 'ok');
      } catch (e) {
        cb.checked = !cb.checked;
        fail('切换 QR 降级', e);
      }
    });
  }

  /* ================================================================== *
   * 接码页：手工取号 / 收码 / 释放
   * ------------------------------------------------------------------
   * 完全不依赖自动化流程。状态映射：
   *   smsbower 的 wait / retry / cancel / ok
   *   → 界面上的 waiting / expired / cancelled / code_received
   * 只对 waiting 的卡每 5 秒轮询一次；切走页面就停。
   * ================================================================== */

  let smsTimer = null;

  async function loadSmsOptions() {
    if (!svcReady()) return;
    const s = state.sms;
    if (!s.countries.length) {
      try {
        const r = await api('GET', '/api/sms/countries');
        const items = (r && r.items) || [];
        s.countries = items
          .map((it) => ({ v: String(it.id ?? it.code ?? ''), t: it.name || it.title || String(it.id ?? '') }))
          .filter((x) => x.v);
      } catch {
        s.countries = [];
      }
      paintSmsSelect();
    }
    if (!s.services.length) {
      try {
        const r = await api('GET', '/api/sms/services');
        const items = (r && r.items) || [];
        s.services = items
          .map((it) => ({ v: String(it.code ?? it.id ?? ''), t: it.name || String(it.code ?? '') }))
          .filter((x) => x.v);
      } catch {
        s.services = [];
      }
      paintSmsSelect();
    }
  }

  function paintSmsSelect() {
    const c = $('#smsCountry');
    const sv = $('#smsService');
    const s = state.sms;
    if (c && !c.options.length) {
      c.appendChild(el('option', { value: '' }, '默认'));
      for (const o of s.countries) c.appendChild(el('option', { value: o.v }, o.t));
      c.value = s.country || '';
    }
    if (sv && !sv.options.length) {
      sv.appendChild(el('option', { value: '' }, 'any'));
      for (const o of s.services) sv.appendChild(el('option', { value: o.v }, `${o.t}`));
      sv.value = s.service || '';
    }
  }

  async function loadSms() {
    if (!svcReady()) {
      notReady();
      return undefined;
    }
    await loadSmsOptions();
    return syncSms();
  }

  async function syncSms() {
    if (!svcReady()) return undefined;
    try {
      const r = await api('GET', '/api/sms/active');
      const items = (r && r.items) || [];
      state.sms.cards = items.map((it) => ({
        id: it.id,
        phone: it.phone,
        country: it.country,
        service: it.service,
        at: it.at,
        state: it.lastState || 'waiting',
        code: it.lastCode || '',
        text: it.lastText || ''
      }));
    } catch {
      /* 拉不到就保留现有卡片 */
    }
    renderSms();
    startSmsTimer();
    return undefined;
  }

  function smsStateLabel(st) {
    if (st === 'code_received') return '已收到';
    if (st === 'expired') return '已过期';
    if (st === 'cancelled') return '已取消';
    if (st === 'waiting') return '等待中';
    return st || '未知';
  }
  function smsStateTone(st) {
    if (st === 'code_received') return 'ok';
    if (st === 'expired') return 'warn';
    if (st === 'cancelled') return 'bad';
    return 'dim';
  }

  function renderSms() {
    const box = $('#smsCards');
    const hint = $('#smsHint');
    const bal = $('#smsBalance');
    if (bal && state.sms.balance) bal.textContent = state.sms.balance;
    if (!box) return;
    const cards = state.sms.cards || [];
    if (hint) {
      const waiting = cards.filter((c) => c.state === 'waiting').length;
      hint.textContent = cards.length ? `共 ${cards.length} 个号码，其中 ${waiting} 个等待中` : '还没有号码';
    }
    box.replaceChildren();
    if (!cards.length) {
      box.appendChild(el('div', { class: 'hint', style: 'padding:18px 4px' }, '点右上角「买一个号码」开始'));
      return;
    }
    for (const c of cards) {
      const waited = Math.max(0, Math.round((Date.now() - (c.at || Date.now())) / 1000));
      const head = el('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' }, [
        el('b', { class: 'mono', style: 'font-size:15px' }, `+${c.phone}`),
        badgeNode(smsStateLabel(c.state), smsStateTone(c.state)),
        el('span', { class: 'hint' }, `${c.country ?? '?'} · ${c.service || 'any'} · 已等 ${waited}s`)
      ]);
      const codeRow = el('div', { style: 'display:flex;align-items:center;gap:10px;margin:8px 0' }, [
        el('span', { class: 'hint' }, '验证码'),
        el(
          'b',
          {
            class: 'mono',
            style: `font-size:${c.code ? '22px' : '14px'};letter-spacing:${c.code ? '2px' : '0'};color:${c.code ? 'var(--ok,#39d98a)' : 'inherit'}`
          },
          c.code || '——'
        )
      ]);
      if (c.code) {
        codeRow.appendChild(
          el('button', { class: 'mini', type: 'button', 'data-sms-copy': c.code }, '复制')
        );
      }
      const acts = el('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, [
        el('button', { class: 'mini ghost', type: 'button', 'data-sms-check': c.id }, '查询短信'),
        el('button', { class: 'mini', type: 'button', 'data-sms-done': c.id }, '完成'),
        el('button', { class: 'mini ghost', type: 'button', 'data-sms-retry': c.id }, '换一个号'),
        el('button', { class: 'mini ghost danger', type: 'button', 'data-sms-cancel': c.id }, '释放')
      ]);
      const card = el(
        'div',
        {
          class: 'panel',
          style: 'padding:12px 14px',
          'data-sms-id': c.id
        },
        [head, codeRow, acts]
      );
      box.appendChild(card);
    }
  }

  async function smsCheck(id) {
    try {
      const r = await api('POST', '/api/sms/status', { id });
      if (!r) return;
      if (r.ok === false) {
        toast(`查询失败：${r.error || ''} ${r.detail || ''}`, 'bad');
        return;
      }
      const card = (state.sms.cards || []).find((c) => c.id === id);
      if (card) {
        card.state = r.state || card.state;
        if (r.code) card.code = r.code;
        card.text = r.raw || card.text;
      }
      if (r.state === 'code_received') toast(`收到验证码 ${r.code}`, 'ok');
      if (r.state === 'cancelled') {
        state.sms.cards = (state.sms.cards || []).filter((c) => c.id !== id);
      }
      renderSms();
    } catch (e) {
      fail('查询短信', e);
    }
  }

  async function smsFinish(id, action) {
    try {
      const r = await api('POST', '/api/sms/finish', { id, action });
      if (r && r.ok === false) {
        toast(`操作失败：${r.error || ''} ${r.detail || ''}`, 'bad');
        return;
      }
      if (action === 'retry') {
        const card = (state.sms.cards || []).find((c) => c.id === id);
        if (card) {
          card.state = 'waiting';
          card.code = '';
          card.at = Date.now();
        }
        toast('已申请换号，等新短信', 'ok');
      } else {
        state.sms.cards = (state.sms.cards || []).filter((c) => c.id !== id);
        toast(action === 'done' ? '已完成' : '已释放', 'ok');
      }
      renderSms();
    } catch (e) {
      fail('接码操作', e);
    }
  }

  function startSmsTimer() {
    if (smsTimer) return;
    smsTimer = setInterval(() => {
      if (document.hidden || state.page !== 'sms') return;
      const waiting = (state.sms.cards || []).filter((c) => c.state === 'waiting');
      if (!waiting.length) return;
      for (const c of waiting.slice(0, 3)) smsCheck(c.id);
    }, 5000);
  }

  function bindSms() {
    const buy = $('#btnSmsBuy');
    if (buy) {
      buy.addEventListener('click', async () => {
        if (!svcReady()) return toast('服务未运行', 'bad');
        const country = $('#smsCountry') && $('#smsCountry').value;
        const service = $('#smsService') && $('#smsService').value;
        state.sms.country = country || '';
        state.sms.service = service || '';
        buy.disabled = true;
        try {
          const body = {};
          if (country) body.country = Number(country);
          if (service) body.service = service;
          const r = await api('POST', '/api/sms/number', body);
          if (!r || r.ok === false) {
            toast(`取号失败：${(r && (r.detail || r.error)) || '未知'}`, 'bad');
            return;
          }
          state.sms.cards = (state.sms.cards || []).concat([
            {
              id: r.id,
              phone: r.phone,
              country: r.country,
              service: r.service,
              at: r.at || Date.now(),
              state: r.lastState || 'waiting',
              code: '',
              text: ''
            }
          ]);
          renderSms();
          startSmsTimer();
          toast(`已取号 +${r.phone}`, 'ok');
        } catch (e) {
          fail('取号', e);
        } finally {
          buy.disabled = false;
        }
      });
    }

    const balBtn = $('#btnSmsBalance');
    if (balBtn) {
      balBtn.addEventListener('click', async () => {
        balBtn.disabled = true;
        try {
          const r = await api('POST', '/api/sms/balance', {});
          if (r && r.ok) {
            state.sms.balance = String(r.balance);
            const b = $('#smsBalance');
            if (b) b.textContent = state.sms.balance;
            toast(`余额 ${r.balance}`, 'ok');
          } else {
            toast(`余额查询失败：${(r && (r.detail || r.error)) || '未知'}`, 'bad');
          }
        } catch (e) {
          fail('查询余额', e);
        } finally {
          balBtn.disabled = false;
        }
      });
    }

    const refBtn = $('#btnSmsRefresh');
    if (refBtn) refBtn.addEventListener('click', () => syncSms());

    const box = $('#smsCards');
    if (box) {
      box.addEventListener('click', (e) => {
        const t = e.target;
        if (!t || !t.getAttribute) return;
        const copy = t.getAttribute('data-sms-copy');
        if (copy) {
          const done = () => toast(`已复制 ${copy}`, 'ok');
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(copy).then(done).catch(() => toast(copy, 'ok'));
          } else {
            toast(copy, 'ok');
          }
          return;
        }
        const chk = t.getAttribute('data-sms-check');
        if (chk) return smsCheck(chk);
        const doneId = t.getAttribute('data-sms-done');
        if (doneId) return smsFinish(doneId, 'done');
        const retryId = t.getAttribute('data-sms-retry');
        if (retryId) return smsFinish(retryId, 'retry');
        const cancelId = t.getAttribute('data-sms-cancel');
        if (cancelId) {
          if (!window.confirm('释放后该号码立即作废，且可能无法退款。继续？')) return undefined;
          return smsFinish(cancelId, 'cancel');
        }
        return undefined;
      });
    }
  }

  function renderAccounts() {
    const tbody = $('#tblAccounts tbody');
    if (!tbody) return;
    const table = $('#tblAccounts');
    // 上一次渲染可能留下「未分组」的独立 tbody，先清掉
    for (const extra of $$('#tblAccounts tbody[data-group]')) extra.remove();

    ensureViewBar();
    paintViewBar();

    const useTree = state.treeSupported && state.accountsView !== 'flat';
    const frag = document.createDocumentFragment();
    let groupFrag = null;

    if (useTree && state.accountsView === 'tree') {
      const masters = state.tree || [];
      const standalone = state.standalone || [];
      for (const m of masters) {
        if (!m || !m.id) continue;
        const collapsed = state.treeCollapsed.has(m.id);
        const kids = Array.isArray(m.children) ? m.children : [];
        frag.appendChild(
          accountRow(Object.assign({ role: 'master' }, m), {
            isMaster: true,
            expander: true,
            expanded: !collapsed,
            slots: m.slots
          })
        );
        if (collapsed) continue;
        for (const kid of kids) {
          if (!kid) continue;
          frag.appendChild(
            accountRow(Object.assign({ role: 'child', parentId: m.id, parentEmail: m.email }, kid), {
              isChild: true,
              indent: true
            })
          );
        }
      }
      if (standalone.length) {
        const collapsed = state.groupCollapsed.has(STANDALONE_GROUP);
        // 占位 <tr> 当分组头，未分组的行放进紧随其后的独立 tbody
        frag.appendChild(
          el('tr', { class: 'gsep', 'data-group': STANDALONE_GROUP }, [
            el('td', { colspan: '8' }, [
              el(
                'button',
                { class: 'mini', type: 'button', 'data-group-toggle': STANDALONE_GROUP, title: collapsed ? '展开' : '收起' },
                collapsed ? '▸' : '▾'
              ),
              document.createTextNode(` 未分组（${standalone.length}）`)
            ])
          ])
        );
        groupFrag = document.createDocumentFragment();
        if (!collapsed) {
          for (const s of standalone) {
            if (!s) continue;
            groupFrag.appendChild(accountRow(Object.assign({ role: 'standalone' }, s), { isStandalone: true }));
          }
        }
      }
      if (!frag.childNodes.length) frag.appendChild(emptyRow(8));
    } else {
      let rows = state.accounts || [];
      if (useTree && state.accountsView === 'master') rows = rows.filter((a) => a && a.role === 'master');
      if (useTree && state.accountsView === 'child') rows = rows.filter((a) => a && a.role === 'child');
      if (!rows.length) {
        frag.appendChild(emptyRow(8, state.treeSupported ? '当前视图没有账号，换个视图试试' : undefined));
      } else {
        for (const a of rows) {
          if (!a) continue;
          const isMaster = a.role === 'master';
          const isChild = a.role === 'child';
          frag.appendChild(
            accountRow(a, {
              isMaster,
              isChild,
              isStandalone: !isMaster && !isChild,
              indent: isChild,
              slots: a.slots
            })
          );
        }
      }
    }

    tbody.textContent = '';
    tbody.appendChild(frag);
    if (groupFrag && table) {
      const gt = el('tbody', { 'data-group': STANDALONE_GROUP });
      gt.appendChild(groupFrag);
      table.appendChild(gt);
    }
    syncCheckStates();
  }

  function syncCheckAll() {
    const all = $('#checkAll');
    if (!all) return;
    const rows = state.accounts || [];
    let n = 0;
    for (const a of rows) if (state.selected.has(a.id)) n++;
    all.checked = rows.length > 0 && n === rows.length;
    all.indeterminate = n > 0 && n < rows.length;
  }

  /** 勾选联动：母号带全部子号，母号在「部分子号被选」时显示 indeterminate */
  function syncCheckStates() {
    const table = $('#tblAccounts');
    if (table) {
      for (const cb of $$('input[data-check]', table)) {
        const id = cb.dataset.check;
        cb.checked = state.selected.has(id);
        const tr = cb.closest('tr');
        if (tr && tr.dataset.role === 'master') {
          const kids = childIdsOf(id);
          let n = 0;
          for (const k of kids) if (state.selected.has(k)) n++;
          cb.indeterminate = kids.length > 0 && n > 0 && n < kids.length;
        } else {
          cb.indeterminate = false;
        }
      }
    }
    syncCheckAll();
    updateBulkCount();
    renderProfileBytesLine();
  }

  /* ---------------- 批量面板：作用域计数 ---------------- */

  /** 当前批量操作会打到多少个账号：勾选优先，否则按当前筛选；limit 只截断不放大 */
  function bulkScope() {
    const rawLimit = Number((($('#bulkLimit') || {}).value || '').trim());
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 0;
    const selected = state.selected.size;
    const bySelection = selected > 0;
    const base = bySelection ? selected : (state.accounts || []).length;
    return { base, limit, n: limit ? Math.min(base, limit) : base, bySelection };
  }

  function updateBulkCount() {
    const box = $('#bulkCount');
    if (!box) return;
    const s = bulkScope();
    box.textContent = `将作用于 ${s.n} 个账号${s.bySelection ? '（勾选）' : '（当前筛选）'}${
      s.limit && s.base > s.limit ? ` · 上限 ${s.limit}` : ''
    }`;
    box.dataset.count = String(s.n);
  }

  /** 原始 payload 里到底有没有 role 字段（flattenTree 会补默认值，所以必须先看原文） */
  function treeHasRoles(tree, standalone) {
    const list = [];
    for (const m of tree || []) {
      if (!m) continue;
      list.push(m);
      for (const kid of Array.isArray(m.children) ? m.children : []) if (kid) list.push(kid);
    }
    for (const s of standalone || []) if (s) list.push(s);
    return list.some((a) => a && a.role);
  }

  function flattenTree(tree, standalone) {
    const supported = treeHasRoles(tree, standalone);
    const out = [];
    for (const raw of tree || []) {
      if (!raw || !raw.id) continue;
      const m = Object.assign({}, raw);
      const kids = Array.isArray(raw.children) ? raw.children : [];
      m.children = kids;
      if (supported) {
        m.role = m.role || 'master';
        const cap = Number(m.capacity) || 0;
        // 只有容量明确大于 0 才本地补 slots；否则留空交给 normSlots 兜底（0/5 空闲 5），
        // 免得把「服务端没给 slots」误算成 free:0 而禁用挂载。
        if (!m.slots && cap > 0) {
          m.slots = {
            used: kids.length,
            capacity: cap,
            free: Math.max(0, cap - kids.length),
            overCapacity: kids.length > cap
          };
        }
      }
      out.push(m);
      for (const kid of kids) {
        if (!kid) continue;
        const c = Object.assign({}, kid);
        if (supported) {
          c.role = c.role || 'child';
          c.parentId = c.parentId || m.id;
          c.parentEmail = c.parentEmail || m.email;
        }
        out.push(c);
      }
    }
    for (const raw of standalone || []) {
      if (!raw) continue;
      const s = Object.assign({}, raw);
      if (supported) s.role = s.role || 'standalone';
      out.push(s);
    }
    return out;
  }

  /** 某母号的子号 id 列表（树缓存优先，退回 parentId 反查） */
  function childIdsOf(masterId) {
    const m = (state.tree || []).find((x) => x && x.id === masterId);
    if (m && Array.isArray(m.children)) return m.children.map((c) => c && c.id).filter(Boolean);
    return (state.accounts || []).filter((a) => a && a.parentId === masterId).map((a) => a.id);
  }

  function applyTreePayload(data) {
    const tree = Array.isArray(data.tree) ? data.tree : [];
    const standalone = Array.isArray(data.standalone) ? data.standalone : [];
    const supported = treeHasRoles(tree, standalone);
    const flat = flattenTree(tree, standalone);
    state.tree = tree;
    state.standalone = standalone;
    state.accounts = flat;
    state.stats = data.stats || state.stats || {};
    state.runtime = data.runtime || state.runtime || {};
    if (Array.isArray(data.jobs)) state.jobs = data.jobs;
    // 只多回了一个空 tree、账号上没有任何 role → 视为未就绪，回到老扁平观感
    state.treeSupported = flat.length === 0 || supported;
  }

  function applyFlatPayload(data) {
    state.accounts = Array.isArray(data && data.accounts) ? data.accounts : [];
    state.tree = [];
    state.standalone = [];
    state.stats = (data && data.stats) || state.stats || {};
    state.runtime = (data && data.runtime) || state.runtime || {};
    if (data && Array.isArray(data.jobs)) state.jobs = data.jobs;
    state.treeSupported = false;
  }

  /* ---------------- 账号页视图切换（树形 / 扁平 / 仅母号 / 仅子号） ---------------- */

  function ensureViewBar() {
    const page = $('#page-accounts');
    if (!page) return null;
    let bar = $('#accViewBar');
    if (bar) return bar;
    const toolbar = $('.toolbar', page);
    if (!toolbar || !toolbar.parentNode) return null;
    bar = el('div', { class: 'toolbar', id: 'accViewBar' }, [el('span', { class: 'hint' }, '视图')]);
    for (const [key, text] of VIEW_KEYS) {
      bar.appendChild(el('button', { class: 'btn ghost', type: 'button', 'data-view': key, 'aria-pressed': 'false' }, text));
    }
    toolbar.parentNode.insertBefore(bar, toolbar.nextSibling);
    bar.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-view]');
      if (!btn) return;
      setAccountsView(btn.dataset.view);
    });
    return bar;
  }

  function setAccountsView(view) {
    if (!VIEW_KEYS.some(([k]) => k === view)) return;
    state.accountsView = view;
    renderAccounts();
    setStLeft(`账号视图：${(VIEW_KEYS.find(([k]) => k === view) || ['', view])[1]}`);
  }

  function paintViewBar() {
    const bar = $('#accViewBar');
    if (!bar) return;
    // 注意：.toolbar 自带 display:flex，单靠 hidden 属性盖不住，得用行内 display
    bar.style.display = state.treeSupported ? '' : 'none';
    for (const btn of $$('button[data-view]', bar)) {
      const on = btn.dataset.view === state.accountsView;
      btn.className = on ? 'btn' : 'btn ghost';
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }

  function toggleTreeCollapse(id) {
    if (!id) return;
    if (state.treeCollapsed.has(id)) state.treeCollapsed.delete(id);
    else state.treeCollapsed.add(id);
    renderAccounts();
  }

  function toggleGroupCollapse(key) {
    const k = key || STANDALONE_GROUP;
    if (state.groupCollapsed.has(k)) state.groupCollapsed.delete(k);
    else state.groupCollapsed.add(k);
    renderAccounts();
  }

  async function loadAccounts() {
    if (!svcReady()) {
      notReady();
      return undefined;
    }
    return once('accounts', async () => {
      try {
        const params = new URLSearchParams();
        if (state.filter) params.set('status', state.filter);
        if (state.q) params.set('q', state.q);
        if (state.treeSupported !== false) params.set('tree', '1');
        const qs = params.toString();
        const data = await api('GET', `/api/accounts${qs ? `?${qs}` : ''}`);
        const wantTree = state.treeSupported !== false;
        const hasTree = Boolean(data && Object.prototype.hasOwnProperty.call(data, 'tree') && Array.isArray(data.tree));
        // 兜底：老服务端不认 tree=1，响应里没有 tree 键 → 回扁平渲染并隐藏视图切换
        if (wantTree && hasTree) applyTreePayload(data);
        else applyFlatPayload(data);
        indexEmails(state.accounts);
        renderAccounts();
        renderStatBar();
        refreshTotpVisible();
        renderSideJobs();
        setStLeft(`就绪 · ${state.accounts.length} 个账号${state.treeSupported ? ' · 树形' : ''}`);
      } catch (e) {
        fail('加载账号', e);
      }
    });
  }

  async function runAccountAction(id, action) {
    if (!id || !action) return;
    const acc = state.accounts.find((a) => a.id === id);
    const who = acc ? acc.email : id;
    try {
      const data = await api('POST', `/api/accounts/${encodeURIComponent(id)}/${action}`, { params: {} });
      if (action === 'proxy-check') {
        const info = (data && data.info) || {};
        const ok = Boolean(info.ok);
        toast(
          ok
            ? `${who} 代理可用 ${info.exitIp || ''}${info.country ? ` (${info.country})` : ''}`
            : `${who} 代理不可用：${info.error || '未知错误'}`,
          ok ? 'ok' : 'bad'
        );
      } else if (action === 'focus') {
        const ok = Boolean(data && data.ok);
        toast(`${who}：${(data && data.detail) || (ok ? '已置前' : '没有运行中的窗口')}`, ok ? 'ok' : 'bad');
      } else if (action === 'familyaccept') {
        // HTTP 200 也可能带 ok:false（服务端沿用同一约定），统一转成带 data 的错误
        if (data && data.ok === false) throw bodyError(data, '接受邀请失败');
        const state_ = actionStateOf(data);
        const good = !state_ || state_ === 'joined';
        const detail = String((data && (data.detail || (data.job && data.job.detail))) || '');
        toast(
          `${who} · 接受邀请${state_ ? `：${stateText(state_)}` : '已提交'}${detail ? ` · ${clip(detail, 60)}` : ''}`,
          good ? 'ok' : 'bad'
        );
        setStLeft(`已提交 ${who} · 接受邀请${state_ ? `（${state_}）` : ''}`);
        loadAccounts();
        return;
      } else if (action === 'watchlogin') {
        // 只监听、不导航：提示用户去浏览器窗口里自己操作，日志页会持续出现「监听中 Ns」行
        toast(`${who} · 已开始监听人工登录，请在浏览器窗口里操作`, 'ok');
        setStLeft(`监听中 ${who} · 请在浏览器窗口里完成验证码/密码`);
      } else {
        const job = data && data.job;
        toast(`${who} · ${action} 已提交${job && job.id ? ` #${String(job.id).slice(0, 6)}` : ''}`, 'ok');
      }
      setStLeft(`已提交 ${who} · ${action}`);
      loadAccounts();
      // 立刻刷一次任务表：新任务的 state=queued 要参与下一次行渲染（同动作按钮禁用）
      loadJobsQuiet();
    } catch (e) {
      // 409 = 该账号已有相同动作在排队/执行（服务端 DUPLICATE_JOB）。
      // 这不是失败，是「已经在跑了」，用普通提示而不是红色报错，并把已有任务号说清楚。
      if (isDuplicateJob(e)) {
        const dup = (e && e.data) || {};
        const jobId = dup.existingJobId ? ` #${String(dup.existingJobId).slice(0, 6)}` : '';
        toast(`该账号已有相同的 ${action} 任务在排队/执行中${jobId}`, '');
        setStLeft(`${who} · ${action} 已在队列中${jobId}，未重复提交`);
        loadJobsQuiet();
        return;
      }
      if (action === 'familyaccept') {
        // 失败态透传：no_invite / captcha / unknown / rejected 都要出现在提示里
        const body = (e && e.data) || {};
        const state_ = actionStateOf(body);
        const reason = (e && e.message) || '操作失败';
        const msg = `接受邀请失败：${reason}${state_ ? `（state: ${state_}${stateText(state_) ? ` · ${stateText(state_)}` : ''}）` : ''}`;
        state.lastFailAt = Date.now();
        setStLeft(`${who} ${msg}`);
        toast(msg, 'bad');
        // eslint-disable-next-line no-console
        console.error('[app] familyaccept', e);
        return;
      }
      fail(`账号 ${action}`, e);
    }
  }

  /* ---------------- 挂载 / 解除子号 ---------------- */

  function closeAdoptPanel() {
    const pop = $('#accAdoptPop');
    if (pop) pop.remove();
  }

  function adoptCandidates(masterId) {
    const pool = state.standalone && state.standalone.length
      ? state.standalone
      : (state.accounts || []).filter((a) => a && (!a.role || a.role === 'standalone'));
    return pool.filter((a) => a && a.id && a.id !== masterId);
  }

  /** 轻量弹层：复用 .modal/.modal-card 的 fixed 遮罩，不新增 CSS */
  function openAdoptPanel(masterId) {
    if (!masterId) return;
    const master = (state.accounts || []).find((a) => a && a.id === masterId) || { id: masterId, email: masterId };
    closeAdoptPanel();

    const pool = adoptCandidates(masterId);
    const card = el('div', { class: 'modal-card', style: { width: 'min(460px, 92vw)' } });
    card.appendChild(
      el('div', { class: 'modal-head' }, [
        el('h3', null, `挂载子号 · ${master.email || master.id}`),
        el('button', { class: 'x', type: 'button', 'data-adopt-close': '1', title: '关闭' }, '✕')
      ])
    );
    card.appendChild(
      el('p', { class: 'hint' }, pool.length ? '勾选未分组的账号，挂到该母号下：' : '当前没有未分组账号可挂载。')
    );

    const list = el('div', { style: { maxHeight: '220px', overflow: 'auto', display: 'flex', flexDirection: 'column', gap: '6px' } });
    for (const a of pool) {
      list.appendChild(
        el('label', { class: 'row', style: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '12px' } }, [
          el('input', { type: 'checkbox', 'data-adopt-id': a.id }),
          el('span', null, a.email || a.id)
        ])
      );
    }
    card.appendChild(list);
    card.appendChild(el('div', { class: 'hint', id: 'accAdoptMsg' }));
    card.appendChild(
      el('div', { class: 'modal-foot' }, [
        el('span', { class: 'spacer' }),
        el('button', { class: 'btn ghost', type: 'button', 'data-adopt-close': '1' }, '取消'),
        el('button', { class: 'btn', type: 'button', 'data-adopt-ok': masterId }, '确定')
      ])
    );

    const pop = el('div', { class: 'modal', id: 'accAdoptPop' }, [card]);
    document.body.appendChild(pop);
    pop.addEventListener('click', (e) => {
      if (e.target === pop) {
        closeAdoptPanel();
        return;
      }
      if (e.target.closest('[data-adopt-close]')) {
        closeAdoptPanel();
        return;
      }
      const ok = e.target.closest('[data-adopt-ok]');
      if (ok) submitAdopt(ok.dataset.adoptOk, card);
    });

    const first = $('input[data-adopt-id]', card);
    if (first) setTimeout(() => first.focus(), 0);
  }

  function conflictLines(list) {
    return (Array.isArray(list) ? list : []).map((c) => {
      const who = (c && (c.email || c.id || c.raw)) || '冲突项';
      const why = c && (c.reason || c.kind || c.message);
      return why ? `${who}：${why}` : String(who);
    });
  }

  async function submitAdopt(masterId, card) {
    const root = card || $('#accAdoptPop');
    if (!root) return;
    const msg = $('#accAdoptMsg', root);
    const ids = $$('input[data-adopt-id]', root)
      .filter((cb) => cb.checked)
      .map((cb) => cb.dataset.adoptId);
    if (!ids.length) {
      if (msg) msg.textContent = '先勾选至少一个未分组账号';
      return;
    }
    const btn = $('[data-adopt-ok]', root);
    if (btn) btn.disabled = true;
    try {
      const data = await api('POST', `/api/accounts/${encodeURIComponent(masterId)}/adopt`, { childIds: ids });
      if (data && data.ok === false) throw bodyError(data, '挂载失败');
      const n = Number(data && data.adopted);
      const slots = data && data.slots ? normSlots(data.slots) : null;
      const slotText = slots ? ` · 槽位 ${slots.used}/${slots.capacity}` : '';
      toast(`已挂载 ${Number.isFinite(n) ? n : ids.length} 个子号${slotText}`, 'ok');
      closeAdoptPanel();
      await loadAccounts();
    } catch (e) {
      const body = (e && e.data) || {};
      const lines = conflictLines(body.conflicts && body.conflicts.length ? body.conflicts : body.items);
      const head = e && e.status === 409 ? '槽位不足或存在冲突' : (e && e.message) || '挂载失败';
      if (msg) msg.textContent = [head].concat(lines.slice(0, 4)).join('；');
      toast(`挂载失败：${head}${lines.length ? `（${lines.length} 项冲突）` : ''}`, 'bad');
      if (btn) btn.disabled = false;
    }
  }

  async function releaseChildren(masterId) {
    const acc = (state.accounts || []).find((a) => a && a.id === masterId);
    const who = acc ? acc.email || acc.id : masterId;
    const kids = childIdsOf(masterId);
    if (!kids.length) return toast(`${who} 没有子号可解除`, 'bad');
    if (!window.confirm(`解除 ${who} 下的全部 ${kids.length} 个子号？子号会回到未分组。`)) return undefined;
    try {
      const data = await api('POST', `/api/accounts/${encodeURIComponent(masterId)}/release`, { childIds: kids });
      if (data && data.ok === false) throw bodyError(data, '解除失败');
      const n = Number(data && data.released);
      toast(`已解除 ${Number.isFinite(n) ? n : kids.length} 个子号`, 'ok');
      setStLeft(`已解除 ${who} 的子号`);
      await loadAccounts();
    } catch (e) {
      fail('解除子号', e);
    }
    return undefined;
  }

  function actionLabel(action) {
    const sel = $('#bulkAction');
    if (!sel) return action;
    const opt = Array.prototype.slice.call(sel.options).find((o) => o.value === action);
    return opt ? String(opt.textContent).trim() : action;
  }

  async function runBatch(scope) {
    const sel = $('#bulkAction');
    const action = sel ? sel.value : '';
    if (!action) return toast('先选一个批量动作', 'bad');
    if (!svcReady()) return toast('服务未运行，先在左下角启动服务', 'bad');

    const ids = Array.from(state.selected);
    const scopeInfo = bulkScope();
    const limit = scopeInfo.limit;
    let body;
    let tip;
    if (scope === 'selected') {
      if (!ids.length) return toast('先勾选要操作的账号', 'bad');
      const targets = limit ? ids.slice(0, limit) : ids;
      body = { action, ids: targets };
      tip = `对选中的 ${targets.length} 个账号执行「${actionLabel(action)}」？`;
    } else {
      body = { action, status: state.filter || '', q: state.q || '' };
      if (limit) body.limit = limit;
      const scopeText = `${state.filter ? `状态 ${state.filter}` : '全部状态'}${
        state.q ? ` + 关键字 ${state.q}` : ''
      }`;
      tip = `对当前筛选（${scopeText}）的 ${scopeInfo.n} 个账号执行「${actionLabel(action)}」？`;
    }
    if (!window.confirm(tip)) return undefined;

    try {
      const data = await api('POST', '/api/batch', body);
      const queued = Number(data && data.queued) || 0;
      const skipped = Number(data && data.skipped) || 0;
      toast(
        `「${actionLabel(action)}」已入队 ${queued} 个任务${skipped ? `，${skipped} 个已有相同任务被跳过` : ''}`,
        queued ? 'ok' : 'bad'
      );
      setStLeft(`批量 ${action} 已提交（${queued}${skipped ? ` / 跳过 ${skipped}` : ''}）`);
      loadAccounts();
      loadJobsQuiet();
    } catch (e) {
      // 整批都被判重复（409）：不是失败，只是这些账号已经在跑了
      if (isDuplicateJob(e)) {
        toast(`这些账号已有相同的「${actionLabel(action)}」任务在排队/执行中`, '');
        setStLeft(`批量 ${action} 未提交：全部已在队列中`);
        loadJobsQuiet();
        return undefined;
      }
      fail(`批量 ${action}`, e);
    }
    return undefined;
  }

  async function deleteSelected() {
    const ids = Array.from(state.selected);
    if (!ids.length) return toast('先勾选要删除的账号', 'bad');
    if (!window.confirm(`确认删除 ${ids.length} 个账号？会从 data/db.json 移除，无法撤销。`)) return undefined;
    try {
      const data = await api('POST', '/api/accounts/delete', { ids });
      state.selected.clear();
      toast(`已删除 ${Number(data && data.removed) || 0} 个账号`, 'ok');
      loadAccounts();
    } catch (e) {
      fail('删除账号', e);
    }
    return undefined;
  }

  function openImportModal() {
    const modal = $('#modalImport');
    if (!modal) return;
    ensureImportUI();
    modal.hidden = false;
    const ta = $('#importText');
    if (ta) setTimeout(() => ta.focus(), 0);
  }

  function closeModal(modal) {
    const m = modal || $('#modalImport');
    if (m) m.hidden = true;
  }

  /* ---------------- 导入三段式：文本 → 预览（dryRun）→ 确认导入 ---------------- */

  const IMPORT_NUMS = [
    ['added', '新增'],
    ['updated', '更新'],
    ['skipped', '跳过'],
    ['conflicts', '冲突']
  ];
  const IMPORT_LIST_LABEL = { conflicts: '冲突', errors: '错误', warnings: '警告' };

  function buildImportPreview() {
    const box = el('div', { class: 'panel', id: 'importPreview', hidden: true });
    box.appendChild(
      el('div', { class: 'panel-head' }, [
        el('h2', null, '导入预览'),
        el('span', { class: 'hint', 'data-prev': 'summary' }, '')
      ])
    );
    const nums = el('div', { class: 'toolbar', style: { padding: '8px 12px' } });
    for (const [key, label] of IMPORT_NUMS) {
      nums.appendChild(el('span', { class: 'badge dim', 'data-num': key }, `${label} 0`));
    }
    box.appendChild(nums);

    box.appendChild(
      el('div', {
        class: 'hint',
        'data-prev': 'tree',
        style: { padding: '0 12px 8px', display: 'flex', flexDirection: 'column', gap: '2px' }
      })
    );

    for (const key of Object.keys(IMPORT_LIST_LABEL)) {
      const det = el('details', { 'data-list': key, style: { padding: '0 12px 6px' } }, [
        el('summary', { class: 'hint' }, `${IMPORT_LIST_LABEL[key]} 0`)
      ]);
      det.appendChild(el('div', { class: 'hint', 'data-body': key, style: { whiteSpace: 'pre-wrap' } }));
      box.appendChild(det);
    }
    return box;
  }

  /** 弹窗内 JS 注入：预览区、填入示例、预览按钮，并给原按钮改名「确认导入」 */
  function ensureImportUI() {
    const modal = $('#modalImport');
    if (!modal) return null;
    const card = $('.modal-card', modal);
    const ta = $('#importText');
    const foot = $('.modal-foot', modal);
    const result = $('#importResult');

    if (ta && !$('#btnImportSample')) {
      const bar = el('div', { class: 'toolbar' }, [
        el('button', { class: 'btn ghost', type: 'button', id: 'btnImportSample' }, '填入示例'),
        el('span', { class: 'hint' }, '示例含母号块 [mail] 与子号缩进写法')
      ]);
      ta.parentNode.insertBefore(bar, ta.nextSibling);
      bar.addEventListener('click', (e) => {
        if (!e.target.closest('#btnImportSample')) return;
        ta.value = IMPORT_SAMPLE;
        ta.focus();
        const r = $('#importResult');
        if (r) r.textContent = '示例已填入，点「预览」先干跑一遍';
      });
    }

    if (foot && !$('#btnPreviewImport')) {
      const prev = el('button', { class: 'btn ghost', type: 'button', id: 'btnPreviewImport', title: '只做 dryRun 校验' }, '预览');
      const spacer = $('.spacer', foot);
      foot.insertBefore(prev, spacer ? spacer.nextSibling : null);
      prev.addEventListener('click', () => runImport(true));
    }

    if (card && !$('#importPreview')) {
      const preview = buildImportPreview();
      // 插在 .modal-foot（#importResult 就挂在里面）之前，视觉上正好在它上方
      if (foot && foot.parentNode === card) card.insertBefore(preview, foot);
      else if (result && result.parentNode === card) card.insertBefore(preview, result);
      else card.appendChild(preview);
    }

    const doBtn = $('#btnDoImport');
    if (doBtn) doBtn.textContent = '确认导入';
    return card;
  }

  function hideImportPreview() {
    const box = $('#importPreview');
    if (box) box.hidden = true;
  }

  function importCount(data) {
    const d = data && typeof data === 'object' ? data : {};
    return {
      added: Number(d.added) || 0,
      updated: Number(d.updated) || 0,
      skipped: Number(d.skipped) || 0,
      conflicts: Array.isArray(d.conflicts) ? d.conflicts : [],
      errors: Array.isArray(d.errors) ? d.errors : [],
      warnings: Array.isArray(d.warnings) ? d.warnings : [],
      groups: Array.isArray(d.groups) ? d.groups : null
    };
  }

  function importSummary(c) {
    const extra = [];
    if (c.conflicts.length) extra.push(`冲突 ${c.conflicts.length}`);
    if (c.errors.length) extra.push(`错误 ${c.errors.length}`);
    if (c.warnings.length) extra.push(`警告 ${c.warnings.length}`);
    return `新增 ${c.added} · 更新 ${c.updated} · 跳过 ${c.skipped}${extra.length ? ` · ${extra.join(' · ')}` : ''}`;
  }

  function fillImportList(box, key, list) {
    const det = $(`details[data-list="${key}"]`, box);
    if (!det) return;
    const summary = $('summary', det);
    const body = $('[data-body]', det);
    if (summary) summary.textContent = `${IMPORT_LIST_LABEL[key]} ${list.length}`;
    if (!body) return;
    body.textContent = '';
    if (!list.length) {
      body.textContent = '无';
      return;
    }
    for (const item of list.slice(0, 50)) {
      const lineNo = item && item.line != null ? Number(item.line) : NaN;
      const reason = (item && (item.reason || item.message || item.kind || item.error)) || '—';
      const raw = (item && (item.raw || item.text || item.email)) || '';
      body.appendChild(
        el('div', null, `第 ${Number.isFinite(lineNo) ? lineNo : '?'} 行 · ${reason} · ${clip(raw, 60) || '—'}`)
      );
    }
    if (list.length > 50) body.appendChild(el('div', null, `… 还有 ${list.length - 50} 条未展开`));
  }

  function fillImportTree(box, groups) {
    const treeBox = $('[data-prev="tree"]', box);
    if (!treeBox) return;
    treeBox.textContent = '';
    if (!groups) {
      treeBox.textContent = '服务端未支持预览，直接导入';
      return;
    }
    if (!groups.length) {
      treeBox.textContent = '没有可分组的内容（全部是独立账号或空输入）';
      return;
    }
    for (const g of groups) {
      const email = g && (g.email || g.masterEmail || g.master || g.key || g.raw);
      const isNew = Boolean(g && (g.isNew != null ? g.isNew : g.is_new));
      const line = el('div', null, [
        el('b', null, String(email || '（未命名母号）')),
        document.createTextNode(' '),
        badgeNode(isNew ? '新' : '已存在', isNew ? 'ok' : 'dim')
      ]);
      treeBox.appendChild(line);
      const kids = Array.isArray(g && g.children) ? g.children : Array.isArray(g && g.items) ? g.items : [];
      for (const kid of kids) {
        const ke = (kid && (kid.email || kid.raw || kid.key)) || '（未命名）';
        const knew = Boolean(kid && (kid.isNew != null ? kid.isNew : kid.is_new));
        treeBox.appendChild(
          el('div', { style: { paddingLeft: '16px' } }, [
            el('span', { class: 'hint' }, '└ '),
            el('span', null, String(ke)),
            document.createTextNode(' '),
            badgeNode(knew ? '新' : '已存在', knew ? 'ok' : 'dim')
          ])
        );
      }
    }
  }

  function renderImportPreview(data) {
    const box = $('#importPreview');
    if (!box) return { groups: false };
    const c = importCount(data);
    box.hidden = false;

    for (const [key] of IMPORT_NUMS) {
      const span = $(`[data-num="${key}"]`, box);
      if (!span) continue;
      const label = (IMPORT_NUMS.find(([k]) => k === key) || ['', key])[1];
      const n = key === 'conflicts' ? c.conflicts.length : c[key];
      span.textContent = `${label} ${n}`;
      span.className = `badge ${n ? (key === 'conflicts' ? 'bad' : 'ok') : 'dim'}`;
    }

    fillImportTree(box, c.groups);
    fillImportList(box, 'conflicts', c.conflicts);
    fillImportList(box, 'errors', c.errors);
    fillImportList(box, 'warnings', c.warnings);

    const summary = $('[data-prev="summary"]', box);
    if (summary) summary.textContent = c.groups ? `预览（dryRun）· ${importSummary(c)}` : `dryRun · ${importSummary(c)}`;
    return { groups: Boolean(c.groups) };
  }

  async function runImport(dryRun) {
    ensureImportUI();
    const ta = $('#importText');
    const proxyInput = $('#importProxy');
    const result = $('#importResult');
    const text = ta ? ta.value : '';
    if (!String(text).trim()) {
      toast('先粘贴要导入的账号内容', 'bad');
      return undefined;
    }

    const proxy = proxyInput ? proxyInput.value.trim() : '';
    // 行内写了 role= / 组= / [X] 的以行为准；这里只给没写的行兜底
    const roleDef = ($('#importRole') && $('#importRole').value) || '';
    const groupDef = ($('#importGroup') && $('#importGroup').value.trim()) || '';
    const parentDef = ($('#importParent') && $('#importParent').value.trim()) || '';
    const defaults = {};
    if (proxy) defaults.proxy = proxy;
    if (roleDef) defaults.role = roleDef;
    if (groupDef) defaults.groupKey = groupDef;
    if (parentDef) defaults.parentEmail = parentDef;
    const buttons = [$('#btnDoImport'), $('#btnPreviewImport')].filter(Boolean);
    for (const b of buttons) b.disabled = true;
    if (result) result.textContent = dryRun ? '预览中…' : '导入中…';
    try {
      const data = await api('POST', '/api/accounts/import', {
        text,
        defaults,
        dryRun: Boolean(dryRun)
      });
      if (data && data.ok === false) throw bodyError(data, dryRun ? '预览失败' : '导入失败');
      const c = importCount(data);

      if (dryRun) {
        const r = renderImportPreview(data);
        if (result) result.textContent = r.groups ? `预览：${importSummary(c)}` : '服务端未支持预览，直接导入';
        toast(
          r.groups ? `预览完成：${importSummary(c)}` : '服务端未支持预览，可直接点「确认导入」',
          r.groups && (c.conflicts.length || c.errors.length) ? 'bad' : r.groups ? 'ok' : ''
        );
        return undefined;
      }

      if (result) result.textContent = `导入完成：${importSummary(c)}`;
      toast(`导入完成：${importSummary(c)}`, c.errors.length || c.conflicts.length ? 'bad' : 'ok');
      hideImportPreview();
      closeModal($('#modalImport'));
      await loadAccounts();
    } catch (e) {
      const msg = (e && e.message) || String(e);
      if (dryRun) {
        // 服务端还没实现 dryRun（400/404/501 或直接返回不是 JSON）→ 允许直接导入
        const box = $('#importPreview');
        if (box) {
          box.hidden = false;
          const treeBox = $('[data-prev="tree"]', box);
          if (treeBox) treeBox.textContent = `服务端未支持预览，直接导入（${msg}）`;
          const summary = $('[data-prev="summary"]', box);
          if (summary) summary.textContent = 'dryRun 不可用';
        }
        if (result) result.textContent = `预览不可用：${msg}`;
        toast('服务端未支持预览，可直接点「确认导入」', '');
        setStLeft(`预览不可用：${msg}`);
      } else {
        if (result) result.textContent = `导入失败：${msg}`;
        fail('导入账号', e);
      }
    } finally {
      for (const b of buttons) b.disabled = false;
    }
    return undefined;
  }

  /* ================================================================== *
   * 任务页
   * ================================================================== */
  function runtimeText(rt) {
    const r = rt || {};
    return `排队 ${Number(r.queued) || 0} · 运行 ${Number(r.active) || 0} · 完成 ${
      Number(r.done) || 0
    } · 失败 ${Number(r.failed) || 0}`;
  }

  function renderJobs() {
    const summary = $('#taskSummary');
    if (summary) summary.textContent = runtimeText(state.runtime);

    const tbody = $('#tblJobs tbody');
    if (!tbody) return;
    tbody.textContent = '';
    const jobs = state.jobs || [];
    if (!jobs.length) {
      tbody.appendChild(
        el('tr', { class: 'empty' }, [el('td', { colspan: '7' }, '暂无任务；在账号页点任意动作或概览页快捷操作')])
      );
      return;
    }
    const frag = document.createDocumentFragment();
    jobs.forEach((j, i) => {
      const email = state.emailById.get(j.accountId) || j.accountId || '—';
      const started = j.startedAt || j.createdAt;
      const dur = j.startedAt ? (j.endedAt || Date.now()) - j.startedAt : 0;
      const err = j.error ? el('span', { class: 'hint', title: String(j.error) }, clip(j.error, 40)) : el('span', { class: 'hint' }, '—');
      frag.appendChild(
        el('tr', null, [
          el('td', { class: 'mono', title: String(j.id || '') }, String(i + 1)),
          el('td', null, email),
          el('td', null, [badgeNode(j.action || '—', 'dim')]),
          el('td', null, [badgeNode(JOB_LABEL[j.state] || j.state || '—', JOB_TONE[j.state] || 'dim')]),
          el('td', { class: 'mono' }, fmtTime(started)),
          el('td', { class: 'mono' }, j.startedAt ? fmtDur(dur) : '—'),
          el('td', null, [err])
        ])
      );
    });
    tbody.appendChild(frag);
  }

  async function loadJobs() {
    if (!svcReady()) {
      notReady();
      return undefined;
    }    return once('jobs', async () => {
      try {
        const jobsData = await api('GET', '/api/jobs');
        state.jobs = Array.isArray(jobsData.jobs) ? jobsData.jobs : [];
        state.runtime = jobsData.runtime || {};
        // /api/jobs 只有 accountId，邮箱从账号列表补齐（一次低成本请求）
        const accData = await api('GET', '/api/accounts').catch(() => null);
        if (accData && Array.isArray(accData.accounts)) indexEmails(accData.accounts);
        renderJobs();
        setStLeft(`就绪 · ${state.jobs.length} 个任务`);
      } catch (e) {
        fail('加载任务', e);
      }
    });
  }

  /**
   * 静默刷任务表：只更新 state.jobs（账号页「同动作禁用」的判据），
   * 不写状态栏、不弹错、不抢 once('jobs') 的锁 —— 否则用户切到任务页那一下的显式刷新会被吞掉。
   */
  async function loadJobsQuiet() {
    if (!svcReady()) return undefined;
    try {
      const data = await api('GET', '/api/jobs');
      const next = Array.isArray(data && data.jobs) ? data.jobs : [];
      const before = busySignature(state.jobs);
      state.jobs = next;
      if (data && data.runtime) state.runtime = data.runtime;
      if (busySignature(next) !== before && state.page === 'accounts') renderAccounts();
    } catch {
      /* 静默轮询失败不打扰用户，下一轮再试 */
    }
    return undefined;
  }

  /* ================================================================== *
   * 日志页
   * ================================================================== */
  function normalizeLog(item) {
    if (item == null) return null;
    if (typeof item === 'string') {
      const line = item.trim();
      return line ? { ts: 0, line: item, source: '' } : null;
    }
    const line = item.line != null ? item.line : item.msg != null ? item.msg : '';
    if (!String(line).length) return null;
    return {
      ts: Number(item.ts) || 0,
      line: String(line),
      source: item.source ? String(item.source) : ''
    };
  }

  function levelClass(entry) {
    const text = `${entry.source ? `[${entry.source}] ` : ''}${entry.line}`;
    const lower = text.toLowerCase();
    if (lower.indexOf('[err]') >= 0 || /\berror\b/.test(lower) || text.indexOf('失败') >= 0) return 'lv-error';
    if (/\bwarn(ing)?\b/.test(lower) || text.indexOf('警告') >= 0) return 'lv-warn';
    if (/\bok\b/.test(lower) || text.indexOf('就绪') >= 0) return 'lv-ok';
    if (/\bdim\b/.test(lower)) return 'lv-dim';
    return '';
  }

  function matchesLogFilter(entry) {
    if (!state.logFilter) return true;
    const f = state.logFilter;
    return entry.line.toLowerCase().indexOf(f) >= 0 || entry.source.toLowerCase().indexOf(f) >= 0;
  }

  function buildLogNode(entry) {
    const div = document.createElement('div');
    const lv = levelClass(entry);
    if (lv) div.className = lv;

    if (entry.ts) {
      const time = document.createElement('span');
      time.className = 'src';
      time.textContent = `${fmtTime(entry.ts)} `;
      div.appendChild(time);
    }
    if (entry.source) {
      const src = document.createElement('span');
      src.className = 'src';
      src.textContent = `[${entry.source}] `;
      div.appendChild(src);
    }
    div.appendChild(document.createTextNode(entry.line));
    return div;
  }

  function isAtBottom(box) {
    return box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  }

  function updateLogCount() {
    const el = $('#logCount');
    if (!el) return;
    const total = state.logs.length;
    // 没有任何行（或没开过滤）时只报总数，避免出现「0 / 0 行」这种读起来别扭的写法
    if (!state.logFilter || total === 0) {
      el.textContent = `${total} 行`;
      return;
    }
    let n = 0;
    for (const e of state.logs) if (matchesLogFilter(e)) n++;
    el.textContent = `${n} / ${total} 行`;
  }

  function renderLogs() {
    const box = $('#logBox');
    if (!box) return;
    const atBottom = isAtBottom(box);
    const entries = state.logs.filter(matchesLogFilter);
    // 全量重绘前丢掉待追加批次：这些行已经在 state.logs 里，避免重复渲染
    pendingNodes = [];
    const frag = document.createDocumentFragment();
    for (const e of entries) frag.appendChild(buildLogNode(e));

    if (typeof box.replaceChildren === 'function') box.replaceChildren(frag);
    else {
      box.textContent = '';
      box.appendChild(frag);
    }

    state.logDirty = false;
    updateLogCount();
    if (!state.logPaused && atBottom) box.scrollTop = box.scrollHeight;
    return undefined;
  }

  let pendingNodes = [];
  let flushQueued = false;

  function appendLogNodes(entries) {
    const box = $('#logBox');
    if (!box) return;
    const frag = document.createDocumentFragment();
    for (const e of entries) if (matchesLogFilter(e)) frag.appendChild(buildLogNode(e));
    if (!frag.childNodes.length) return;

    box.appendChild(frag);
    let overflow = box.childElementCount - MAX_LOGS;
    while (overflow-- > 0 && box.firstChild) box.removeChild(box.firstChild);

    if (!state.logPaused) {
      const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
      if (near) box.scrollTop = box.scrollHeight;
    }
  }

  function scheduleLogFlush() {
    if (flushQueued) return;
    flushQueued = true;
    const run = () => {
      flushQueued = false;
      const batch = pendingNodes;
      pendingNodes = [];
      if (!batch.length) return;
      if (state.page !== 'logs' || state.logDirty || document.hidden) {
        state.logDirty = true;
        updateLogCount();
        return;
      }
      appendLogNodes(batch);
      updateLogCount();
    };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
    else setTimeout(run, 80);
  }

  function addLogEntry(raw) {
    const entry = normalizeLog(raw);
    if (!entry) return;
    state.logs.push(entry);
    if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS);

    if (state.page === 'logs' && !state.logDirty && !document.hidden) {
      pendingNodes.push(entry);
      scheduleLogFlush();
    } else {
      state.logDirty = true;
      updateLogCount();
    }
  }

  async function initLogs() {
    if (!window.desk || typeof window.desk.tail !== 'function') {
      state.logDirty = true;
      return;
    }
    try {
      const tail = await window.desk.tail();
      // desk.tail() 现约定返回 [{ts,line,source}]；老实现是字符串数组，normalizeLog 两种都吃
      const list = Array.isArray(tail) ? tail : [];
      for (const item of list) {
        const entry = normalizeLog(item);
        if (entry) state.logs.push(entry);
      }
      if (state.logs.length > MAX_LOGS) state.logs.splice(0, state.logs.length - MAX_LOGS);
    } catch (e) {
      // tail 失败不致命，只是没有历史行
      // eslint-disable-next-line no-console
      console.warn('[app] 读取日志尾部失败', e);
    }
    state.logDirty = true;
    updateLogCount();
    // 右栏「运行日志」同步一份历史（否则它只会显示启动之后的新日志，看起来像空的）
    state.sideLogs = state.logs.slice(-12).map((e) => e.line);
    const sidePre = $('#sideLogs');
    if (sidePre) {
      sidePre.textContent = state.sideLogs.join('\n');
      sidePre.scrollTop = sidePre.scrollHeight;
    }
  }

  function toggleLogPause() {
    state.logPaused = !state.logPaused;
    const btn = $('#btnLogPause');
    if (btn) btn.textContent = state.logPaused ? '继续滚动' : '暂停滚动';
    const box = $('#logBox');
    if (!state.logPaused && box) box.scrollTop = box.scrollHeight;
  }

  function clearLogs() {
    state.logs = [];
    pendingNodes = [];
    const box = $('#logBox');
    if (box) box.textContent = '';
    state.logDirty = false;
    updateLogCount();
    toast('日志已清空', 'ok');
  }

  /* ================================================================== *
   * 设置页
   * ================================================================== */
  /** 设置页所有「配置路径 → 控件」映射集中在这里，回填与保存共用，避免两边漂移 */
  const CFG_FIELDS = {
    // 文本
    setAttach: ['attachEndpoint', 'text'],
    setLocale: ['locale', 'text'],
    setProxyCheckUrl: ['proxyCheckUrl', 'text'],
    setPaymentsUrl: ['payments.settingsUrl', 'text'],
    setForceTz: ['fingerprint.forceTimezone', 'text-null'],
    setForceLocale: ['fingerprint.forceLocale', 'text-null'],
    // 数字
    setConcurrency: ['maxConcurrentInstances', 'int'],
    setStagger: ['launchStaggerMs', 'int'],
    setChallengeWait: ['login.challengeWaitMs', 'int'],
    setOtpWait: ['login.otpWaitSeconds', 'int'],
    setStepTimeout: ['login.stepTimeoutMs', 'int'],
    setLoginRetry: ['login.retry', 'int'],
    setInviteLimit: ['family.perAccountInviteLimit', 'int'],
    setCloseReason: ['payments.closeReasonIndex', 'int'],
    // 勾选（默认 true 的开关：配置里 undefined 也当作开）
    setHeadless: ['headless', 'bool'],
    setKeepOpen: ['keepBrowserOpenOnError', 'bool'],
    setSaveState: ['stateSaveAfterTask', 'bool'],
    setRequireProxy: ['proxy.requireForLogin', 'bool'],
    setRebuildDirect: ['proxy.rebuildOnDirectForLogin', 'bool'],
    setAutoInvite: ['family.autoInviteChildren', 'bool-default-true'],
    setAutoAccept: ['family.autoAcceptOnChildChain', 'bool-default-true'],
    setWebgl: ['fingerprint.webglSpoof', 'bool'],
    setVaryHw: ['fingerprint.varyHardware', 'bool'],
    setWebrtcLegacy: ['webrtc.legacyPolicy', 'bool'],
    setStealth: ['stealth.enabled', 'bool-default-true'],
    setWarmupEnabled: ['warmup.enabled', 'bool-default-true'],
    // 下拉
    setAuthInSidecar: ['proxy.authInSidecar', 'select']
  };

  function cfgGet(obj, dotted) {
    return String(dotted)
      .split('.')
      .reduce((acc, k) => (acc && typeof acc === 'object' ? acc[k] : undefined), obj);
  }

  /** 按 "a.b.c" 往 patch 里写值，中间层缺就建对象（saveConfig 的 deepMerge 负责合并） */
  function setDeep(obj, dotted, value) {
    const keys = String(dotted).split('.');
    let cur = obj;
    for (let i = 0; i < keys.length - 1; i++) {
      const k = keys[i];
      if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
      cur = cur[k];
    }
    cur[keys[keys.length - 1]] = value;
    return obj;
  }

  /** profile 大小缓存（详情抽屉 / 设置页共用；列表接口不含这个字段，按需拉） */
  const profileBytesById = new Map();

  async function fetchProfileBytes(accountId) {
    if (!accountId || profileBytesById.has(accountId)) return;
    try {
      const st = await api('GET', `/api/accounts/${encodeURIComponent(accountId)}/profile`);
      profileBytesById.set(accountId, Number(st && st.bytes) || 0);
    } catch {
      profileBytesById.set(accountId, null);
    }
    renderProfileBytesLine();
  }

  function renderProfileBytesLine() {
    const box = $('#setProfileBytes');
    if (!box) return;
    const ids = state.selected.size
      ? Array.from(state.selected)
      : state.lastProfileId
        ? [state.lastProfileId]
        : [];
    if (!ids.length) {
      box.textContent = '—（先勾选账号，或点开账号详情）';
      return;
    }
    const known = ids.map((id) => profileBytesById.get(id));
    for (const id of ids) if (!profileBytesById.has(id)) fetchProfileBytes(id);
    if (known.some((v) => v == null)) {
      box.textContent = `读取中…（${ids.length} 个账号）`;
      return;
    }
    const total = known.reduce((a, b) => a + (Number(b) || 0), 0);
    box.textContent = `${fmtBytes(total)}（${ids.length} 个账号）`;
  }

  function fillConfigForm(cfg) {
    const c = cfg || {};
    const mode = $('#setMode');
    if (mode && c.browserMode) {
      const has = Array.prototype.slice.call(mode.options).some((o) => o.value === c.browserMode);
      if (has) mode.value = c.browserMode;
      else {
        // 配置里是下拉里没有的模式（加 edge 之前存的历史配置就是这种）：
        // 补一个 option，否则 select.value 被静默置空、保存时把原值洗掉。
        const opt = document.createElement('option');
        opt.value = c.browserMode;
        opt.textContent = modeLabel(c.browserMode);
        mode.appendChild(opt);
        mode.value = c.browserMode;
      }
    }

    for (const id of Object.keys(CFG_FIELDS)) {
      const [path, kind] = CFG_FIELDS[id];
      const node = document.getElementById(id);
      if (!node) continue;
      const raw = cfgGet(c, path);
      if (kind === 'text') {
        node.value = raw == null ? '' : String(raw);
      } else if (kind === 'text-null') {
        node.value = raw == null ? '' : String(raw);
      } else if (kind === 'int') {
        node.value = raw == null || raw === '' ? '' : String(raw);
      } else if (kind === 'bool') {
        node.checked = Boolean(raw);
      } else if (kind === 'bool-default-true') {
        node.checked = raw !== false;
      } else if (kind === 'select') {
        const want = raw == null ? '' : String(raw);
        const has = Array.prototype.slice.call(node.options).some((o) => o.value === want);
        if (has) node.value = want;
      }
    }

    // 指纹注入总闸：缺省即视为开（历史 settings.json 里没有 stealth 键时不能显示成"已关"）。
    // 判定表达式与 browser.js 的 useStealth 一模一样，避免界面说关、实际在注入。
    const stealthBox = document.getElementById('setStealth');
    if (stealthBox) {
      const stealthOn = c.stealth?.enabled !== false;
      stealthBox.checked = stealthOn;
      stealthBox.title = stealthOn ? '启动时注入指纹脚本（stealth.js）' : '不注入指纹脚本，纯原生浏览器';
    }

    renderProfileBytesLine();
  }

  async function loadConfig() {
    if (!svcReady()) {
      notReady();
      return undefined;
    }
    return once('config', async () => {
      try {
        const data = await api('GET', '/api/config');
        // 真实结构是 { ok, config, meta }，不是扁平
        state.config = data.config || {};
        state.meta = data.meta || {};
        if (data.meta && data.meta.statusLabels) {
          state.statusLabels = Object.assign({}, STATUS_LABELS, data.meta.statusLabels);
        }
        fillConfigForm(state.config);
        if (state.page === 'overview') renderOverview();
      } catch (e) {
        fail('读取配置', e);
      }
    });
  }

  function numOr(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  async function saveConfig() {
    if (!svcReady()) return toast('服务未运行，先启动服务', 'bad');
    const patch = {
      browserMode: ($('#setMode') || {}).value || 'sidecar',
      headless: Boolean($('#setHeadless') && $('#setHeadless').checked),
      maxConcurrentInstances: Math.max(1, Math.round(numOr(($('#setConcurrency') || {}).value, 3))),
      launchStaggerMs: Math.max(0, Math.round(numOr(($('#setStagger') || {}).value, 1500))),
      keepBrowserOpenOnError: Boolean($('#setKeepOpen') && $('#setKeepOpen').checked),
      stateSaveAfterTask: Boolean($('#setSaveState') && $('#setSaveState').checked),
      locale: (($('#setLocale') || {}).value || '').trim() || 'zh-CN'
    };

    // 文本/数字：空串不发送（否则会把已有值洗成空）。
    // 例外：fingerprint.forceTimezone / forceLocale 的「清空」语义就是 null，
    // 只有显式发 null 才能抹掉已存的值 —— 这两个键走 text-null。
    for (const id of Object.keys(CFG_FIELDS)) {
      const [path, kind] = CFG_FIELDS[id];
      const node = document.getElementById(id);
      if (!node) continue;
      if (kind === 'int') {
        const raw = String(node.value == null ? '' : node.value).trim();
        if (raw === '') continue;
        const n = Number(raw);
        if (!Number.isFinite(n)) continue;
        setDeep(patch, path, Math.round(n));
      } else if (kind === 'text') {
        const raw = String(node.value == null ? '' : node.value).trim();
        if (raw === '') continue;
        setDeep(patch, path, raw);
      } else if (kind === 'text-null') {
        const raw = String(node.value == null ? '' : node.value).trim();
        setDeep(patch, path, raw === '' ? null : raw);
      } else if (kind === 'bool' || kind === 'bool-default-true') {
        setDeep(patch, path, Boolean(node.checked));
      } else if (kind === 'select') {
        const raw = String(node.value == null ? '' : node.value);
        if (raw === '') continue;
        setDeep(patch, path, raw);
      }
    }
    // browserMode/headless 等已手写在上面；空对象不落盘（免得把整组配置压成 {}）
    for (const k of ['login', 'family', 'payments', 'proxy', 'fingerprint', 'warmup', 'webrtc', 'stealth']) {
      if (patch[k] && typeof patch[k] === 'object' && !Object.keys(patch[k]).length) delete patch[k];
    }

    const btn = $('#btnSaveCfg');
    if (btn) btn.disabled = true;
    try {
      const data = await api('PATCH', '/api/config', patch);
      if (data && data.config) {
        state.config = data.config;
        fillConfigForm(state.config);
      }
      toast('服务配置已保存', 'ok');
      setStLeft('服务配置已写入 config/settings.json');
      const hint = $('#cfgSavedHint');
      if (hint) hint.textContent = `已保存 ${Object.keys(patch).join(' / ')}`;
      if (state.page === 'overview') renderOverview();
    } catch (e) {
      fail('保存服务配置', e);
    } finally {
      if (btn) btn.disabled = false;
    }
    return undefined;
  }

  async function loadDeskSettings() {
    if (!window.desk || !window.desk.settings) return undefined;
    try {
      const s = (await window.desk.settings.get()) || {};
      // 客户端设置字段（main.js DEFAULT_SETTINGS）：openAtLogin / closeToTray / hotkey / zoom
      const login = $('#setLogin');
      if (login) login.checked = Boolean(s.openAtLogin);
      const tray = $('#setTray');
      if (tray) tray.checked = Boolean(s.closeToTray);
      const hotkey = $('#setHotkey');
      if (hotkey) hotkey.value = s.hotkey || '';
      const zoom = $('#setZoom');
      if (zoom) zoom.value = String(Number(s.zoom) || 1);
    } catch (e) {
      fail('读取客户端设置', e);
    }
    return undefined;
  }

  async function saveDeskSettings() {
    if (!window.desk || !window.desk.settings) return toast('客户端桥未就绪', 'bad');
    const zoom = Math.min(1.6, Math.max(0.7, numOr(($('#setZoom') || {}).value, 1)));
    const patch = {
      openAtLogin: Boolean($('#setLogin') && $('#setLogin').checked),
      closeToTray: Boolean($('#setTray') && $('#setTray').checked),
      hotkey: (($('#setHotkey') || {}).value || '').trim(),
      zoom
    };
    const btn = $('#btnSaveDesk');
    if (btn) btn.disabled = true;
    try {
      await window.desk.settings.set(patch);
      toast('客户端设置已保存（缩放与快捷键在重启界面后生效）', 'ok');
      setStLeft('客户端设置已写入 userData/desktop-settings.json');
    } catch (e) {
      fail('保存客户端设置', e);
    } finally {
      if (btn) btn.disabled = false;
    }
    return undefined;
  }


  /* ================================================================== *
   * 轮询
   * ================================================================== */
  function startPolling() {
    setInterval(() => {
      if (document.hidden) return;
      if (state.page === 'overview') loadOverview();
    }, POLL_OVERVIEW);

    setInterval(() => {
      if (document.hidden) return;
      if (state.page === 'accounts') loadAccounts();
    }, POLL_ACCOUNTS);

    setInterval(() => {
      if (document.hidden) return;
      if (state.page === 'tasks') loadJobs();
      // 账号页也要跟任务表：同动作排队时按钮要变灰，否则用户连点几下就是好几条重复任务
      else if (state.page === 'accounts') loadJobsQuiet();
    }, POLL_JOBS);

    setInterval(() => {
      if (document.hidden) return;
      refreshStatus();
      if (state.page === 'overview' && svcReady()) renderOverview();
    }, POLL_STATUS);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      refreshStatus();
      if (svcReady()) refreshCurrent();
    });
  }

  /* ================================================================== *
   * 事件绑定
   * ================================================================== */
  function renderVersions() {
    const el = $('#verLine');
    if (!el) return;
    const v = (window.desk && window.desk.versions) || {};
    el.textContent = `Electron ${v.electron || '—'} · Node ${v.node || '—'}`;
    el.title = v.chrome ? `Chrome ${v.chrome}` : '';
  }

  function bindNav() {
    $$('.nav-item[data-page]').forEach((btn) => {
      btn.addEventListener('click', () => goto(btn.dataset.page));
    });
  }

  function bindTopBar() {
    const refresh = $('#btnRefresh');
    if (refresh) {
      refresh.addEventListener('click', async () => {
        refresh.disabled = true;
        try {
          await refreshCurrent();
          // 刚失败过就别用「已刷新」覆盖掉错误行
          if (Date.now() - (state.lastFailAt || 0) > 800) setStLeft(`已刷新 · ${fmtTime(Date.now())}`);
        } finally {
          refresh.disabled = false;
        }
      });
    }

    const panel = $('#btnPanel');
    if (panel) {
      panel.addEventListener('click', async () => {
        const url = state.svc && state.svc.baseUrl;
        if (!url) return toast('服务地址未知，先启动服务', 'bad');
        try {
          await window.desk.shell('openExternal', url);
        } catch (e) {
          fail('打开面板', e);
        }
        return undefined;
      });
    }

    const q = $('#q');
    if (q) {
      q.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        state.q = String(q.value || '').trim();
        state.selected.clear();
        if (state.page !== 'accounts') goto('accounts');
        else loadAccounts();
      });
    }
  }

  function bindService() {
    const map = [['#btnSvcStart', 'start'], ['#btnSvcRestart', 'restart'], ['#btnSvcStop', 'stop']];
    for (const [sel, op] of map) {
      const btn = $(sel);
      if (btn) btn.addEventListener('click', () => doService(op));
    }
  }

  function bindOverview() {
    $$('[data-quick]').forEach((btn) => {
      btn.addEventListener('click', () => runQuick(btn.dataset.quick, btn));
    });
  }

  async function runQuick(action, btn) {
    if (!svcReady()) return toast('服务未运行，先在左下角启动服务', 'bad');

    const tips = {
      chain: '对全部 pending 账号排队「一键链路」（登录 → 邀请 → 关支付）？',
      login: '对全部 pending 账号排队「批量登录」？',
      launch: '对全部 pending 账号排队「批量启动」？',
      probe: '对全部账号排队「核对登录态」？',
      'proxy-check': '对全部配置了代理的账号逐个做代理检测？数量多时较慢（客户端 8 秒即超时返回，服务端继续跑）。',
      'stop-all': '关闭所有运行中的浏览器实例？'
    };
    if (!window.confirm(tips[action] || `执行 ${action}？`)) return undefined;

    const wasDisabled = btn ? btn.disabled : false;
    if (btn) btn.disabled = true;
    try {
      if (action === 'proxy-check') {
        const data = await api('POST', '/api/proxies/check', {});
        const results = Array.isArray(data && data.results) ? data.results : [];
        const ok = results.filter((r) => r && r.ok).length;
        toast(`代理检测完成：${ok}/${results.length} 可用`, results.length && ok === results.length ? 'ok' : 'bad');
      } else if (action === 'stop-all') {
        const data = await api('POST', '/api/stop-all');
        toast(`已关闭 ${Number(data && data.closed) || 0} 个实例`, 'ok');
      } else if (action === 'probe') {
        // probe 不带 status：服务端会取全部账号
        const data = await api('POST', '/api/batch', { action: 'probe' });
        toast(`已排队 ${Number(data && data.queued) || 0} 个核对任务`, 'ok');
      } else {
        const data = await api('POST', '/api/batch', { action, status: 'pending' });
        toast(`已排队 ${Number(data && data.queued) || 0} 个「${action}」任务`, 'ok');
      }
      setStLeft(`快捷操作 ${action} 已提交`);
      loadOverview();
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (msg.indexOf('超时') >= 0) {
        toast(`${action} 已提交，服务端仍在执行（客户端 8s 超时），稍后刷新查看`, '');
      } else {
        fail(`快捷操作 ${action}`, e);
      }
    } finally {
      if (btn) btn.disabled = wasDisabled;
    }
    return undefined;
  }

  function bindAccounts() {
    const status = $('#fltStatus');
    if (status) {
      status.addEventListener('change', () => {
        state.filter = status.value;
        state.selected.clear();
        loadAccounts();
      });
    }

    const checkAll = $('#checkAll');
    if (checkAll) {
      checkAll.addEventListener('change', () => {
        if (checkAll.checked) state.accounts.forEach((a) => state.selected.add(a.id));
        else state.accounts.forEach((a) => state.selected.delete(a.id));
        renderAccounts();
      });
    }

    // 批量面板：关键词 / 全选 / 反选 / 数量上限
    const fltQ = $('#fltQ');
    if (fltQ) {
      let qTimer = 0;
      fltQ.addEventListener('input', () => {
        clearTimeout(qTimer);
        qTimer = setTimeout(() => {
          state.q = String(fltQ.value || '').trim();
          state.selected.clear();
          loadAccounts();
        }, 260);
      });
    }
    const selAll = $('#btnSelAll');
    if (selAll) {
      selAll.addEventListener('click', () => {
        state.accounts.forEach((a) => state.selected.add(a.id));
        renderAccounts();
      });
    }
    const selNone = $('#btnSelNone');
    if (selNone) {
      selNone.addEventListener('click', () => {
        for (const a of state.accounts) {
          if (state.selected.has(a.id)) state.selected.delete(a.id);
          else state.selected.add(a.id);
        }
        renderAccounts();
      });
    }
    const bulkLimit = $('#bulkLimit');
    if (bulkLimit) bulkLimit.addEventListener('input', () => updateBulkCount());
    const bulkSel = $('#bulkAction');
    if (bulkSel) bulkSel.addEventListener('change', () => updateBulkCount());

    // 点外部 / Esc 关「⋯」菜单；同一时间只开一个
    if (!rowMenuOutsideBound) {
      rowMenuOutsideBound = true;
      document.addEventListener(
        'click',
        (e) => {
          if (!rowMenuEl) return;
          if (e.target.closest('#accRowMenu') || e.target.closest('button[data-more]')) return;
          closeRowMenu();
        },
        true
      );
    }

    const table = $('#tblAccounts');
    if (table) {
      table.addEventListener('click', (e) => {
        const exp = e.target.closest('button[data-expand]');
        if (exp) {
          e.preventDefault();
          toggleTreeCollapse(exp.dataset.expand);
          return;
        }
        const gt = e.target.closest('button[data-group-toggle]');
        if (gt) {
          e.preventDefault();
          toggleGroupCollapse(gt.dataset.groupToggle);
          return;
        }
        // 「⋯」更多操作：先于 data-act 判定（它自己就是 data-more）
        const more = e.target.closest('button[data-more]');
        if (more) {
          e.preventDefault();
          e.stopPropagation();
          if (rowMenuEl) {
            closeRowMenu();
          } else {
            openRowMenu(more);
          }
          return;
        }
        // 邮箱 → 右侧详情抽屉
        const detail = e.target.closest('[data-detail]');
        if (detail) {
          e.preventDefault();
          openAccountDrawer(detail.dataset.detail);
          return;
        }
        const btn = e.target.closest('button[data-act]');
        if (!btn) return;
        e.preventDefault();
        const act = btn.dataset.act;
        if (act === 'adopt') {
          openAdoptPanel(btn.dataset.id);
          return;
        }
        if (act === 'release') {
          releaseChildren(btn.dataset.id);
          return;
        }
        if (act === 'set-browser') {
          openBrowserChooser(btn.dataset.id);
          return;
        }
        if (act === 'reset-profile') {
          resetProfile(btn.dataset.id);
          return;
        }
        runAccountAction(btn.dataset.id, act);
      });
      table.addEventListener('change', (e) => {
        const cb = e.target.closest('input[data-check]');
        if (!cb) return;
        const id = cb.dataset.check;
        const tr = cb.closest('tr');
        const role = tr ? tr.dataset.role : '';
        if (cb.checked) state.selected.add(id);
        else state.selected.delete(id);

        if (role === 'master') {
          // 母号勾选 → 连带其全部子号
          for (const kid of childIdsOf(id)) {
            if (cb.checked) state.selected.add(kid);
            else state.selected.delete(kid);
          }
        } else if (role === 'child' && tr) {
          // 子号联动：取消一个就让母号退出全选，全部选中则母号跟着勾上
          const parentId = tr.dataset.parent;
          if (parentId) {
            const kids = childIdsOf(parentId);
            if (!cb.checked) state.selected.delete(parentId);
            else if (kids.length && kids.every((k) => state.selected.has(k))) state.selected.add(parentId);
          }
        }
        syncCheckStates();
      });
    }

    const bulk = $('#btnBulk');
    if (bulk) bulk.addEventListener('click', () => runBatch('selected'));
    const bulkStatus = $('#btnBulkStatus');
    if (bulkStatus) bulkStatus.addEventListener('click', () => runBatch('filter'));

    const del = $('#btnDelete');
    if (del) del.addEventListener('click', () => deleteSelected());

    const imp = $('#btnImport');
    if (imp) imp.addEventListener('click', () => openImportModal());
    const doImp = $('#btnDoImport');
    if (doImp) doImp.addEventListener('click', () => runImport(false));

    // 视图切换控件与导入三段式 UI 都是 JS 注入，不依赖 index.html 改动
    ensureViewBar();
    paintViewBar();
    ensureImportUI();
  }

  function bindModal() {
    $$('[data-close]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const modal = btn.closest('.modal');
        if (modal) closeModal(modal);
      });
    });
    const modal = $('#modalImport');
    if (modal) {
      modal.addEventListener('click', (e) => {
        if (e.target === modal) closeModal(modal);
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if ($('#accRowMenu')) {
        closeRowMenu();
        return;
      }
      if ($('#accBrowserPop')) {
        closeBrowserChooser();
        return;
      }
      if ($('#accDrawer')) {
        closeAccountDrawer();
        return;
      }
      if ($('#accAdoptPop')) {
        closeAdoptPanel();
        return;
      }
      const m = $('#modalImport');
      if (m && !m.hidden) closeModal(m);
    });
  }

  function bindTasks() {
    const btn = $('#btnJobsRefresh');
    if (btn) {
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await loadJobs();
        } finally {
          btn.disabled = false;
        }
      });
    }
  }

  function bindLogs() {
    const filter = $('#logFilter');
    if (filter) {
      filter.addEventListener('input', () => {
        state.logFilter = String(filter.value || '').trim().toLowerCase();
        renderLogs();
      });
    }
    const pause = $('#btnLogPause');
    if (pause) pause.addEventListener('click', () => toggleLogPause());
    const clear = $('#btnLogClear');
    if (clear) clear.addEventListener('click', () => clearLogs());
  }

  function bindSettings() {
    const saveCfg = $('#btnSaveCfg');
    if (saveCfg) saveCfg.addEventListener('click', () => saveConfig());
    const saveDesk = $('#btnSaveDesk');
    if (saveDesk) saveDesk.addEventListener('click', () => saveDeskSettings());

    $$('[data-desk]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const op = btn.dataset.desk;
        try {
          if (op === 'devtools') {
            await window.desk.app('devtools');
            return;
          }
          const st = state.svc || (await window.desk.status());
          const root = st && st.appRoot;
          if (!root) return toast('拿不到 appRoot，先让主进程回报状态', 'bad');
          const target = op === 'openData' ? joinPath(root, 'data') : root;
          await window.desk.shell('openPath', target);
          toast(`已请求打开 ${target}`, 'ok');
        } catch (e) {
          fail('打开目录', e);
        }
        return undefined;
      });
    });
  }


  function bindDeskStreams() {
    if (!window.desk) return;
    if (typeof window.desk.onState === 'function') {
      window.desk.onState((st) => {
        renderService(st);
        state.svcBusy = false;
        updateServiceButtons();
        if (svcReady() && (state.page === 'overview' || state.page === 'accounts' || state.page === 'tasks')) {
          refreshCurrent();
        }
      });
    }
    if (typeof window.desk.onLog === 'function') {
      window.desk.onLog((entry) => {
      addLogEntry(entry);
      appendSideLog(entry);
    });
    }
    if (typeof window.desk.onGoto === 'function') {
      window.desk.onGoto((page) => goto(page));
    }
    if (typeof window.desk.onEvent === 'function') {
      let timer = 0;
      window.desk.onEvent(() => {
        if (document.hidden) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (svcReady()) refreshCurrent();
        }, 400);
      });
    }
  }

  /* ================================================================== *
   * 启动
   * ================================================================== */
  async function boot() {
    renderVersions();

    if (!window.desk) {
      setStLeft('客户端桥缺失：请在 Foogle 桌面客户端内打开此页面');
      return;
    }

    // 兜底：任何漏网的 Promise 拒绝都不冒泡成未捕获异常
    window.addEventListener('unhandledrejection', (e) => {
      const msg = (e && e.reason && (e.reason.message || e.reason)) || '未知异步错误';
      setStLeft(`未捕获的异步错误：${msg}`);
      // eslint-disable-next-line no-console
      console.error('[app] unhandledrejection', e && e.reason);
    });

    bindNav();
    bindTopBar();
    bindService();
    bindOverview();
    bindAccounts();
    bindModal();
    bindTasks();
    bindLogs();
    bindSettings();
    bindDeskStreams();
    bindBatchBar();
    bindQrToggle();
    bindTotpCopy();
    bindSms();
    startTotpTimer();

    updateLogCount();
    // 先拿到服务状态，首屏才好判断「未就绪」还是「去拉数据」
    await refreshStatus();
    initLogs();
    startPolling();

    goto(parsePage());
  }

  function safeBoot() {
    Promise.resolve()
      .then(boot)
      .catch((e) => {
        setStLeft(`界面初始化失败：${(e && e.message) || e}`);
        // eslint-disable-next-line no-console
        console.error('[app] boot', e);
      });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', safeBoot, { once: true });
  } else {
    safeBoot();
  }
})();
