/**
 * CdpConnection —— 裸 CDP 传输层（WebSocket 上的 JSON-RPC）。
 *
 * 为什么这一层要自己写（设计取舍，别改回去）：
 *   1) 旧驱动层 `connectOverCDP()` 一上来就开 Runtime 域的 enable 命令并 addBinding，
 *      并往页面里塞绑定对象（`window.__pw*`）。这两条命令是当下最主流的
 *      「这个浏览器被自动化接管了」判据，站点侧只读 JS 就能探到。
 *   2) 本层只做命令式 CDP：`Runtime` 域**永不** enable、**永不** addBinding。
 *      需要读页面时只发单条 `Runtime.evaluate` —— CDP 的命令不依赖 domain enable，
 *      不开 domain 就不会产生任何 executionContextCreated / consoleAPICalled 事件面，
 *      页面 JS 侧也就没有任何可观测的回声。
 *   3) 传输用 Node 运行时自带的 WebSocket：
 *        - Node >= 22 有 globalThis.WebSocket（首选，零依赖）
 *        - 老版本退到 undici 的 WebSocket（Node 内置分发，同样零依赖）
 *      两者都拿不到才报错，绝不引入 npm 依赖。
 *
 * 协议要点（flatten 模式）：
 *   - 根会话发浏览器级命令（Target.* / Browser.* / Storage.* / Network.setCookies）
 *   - 每个页面用 `Target.attachToTarget({flatten:true})` 拿到 sessionId，
 *     之后的消息在顶层带 `sessionId` 字段；事件同理，所以我们按 sessionId 精确路由。
 */

/** 单条命令默认超时；由 config.cdp.timeoutMs 覆盖 */
const DEFAULT_TIMEOUT = 45000;

/**
 * 拿一个可用的 WebSocket 实现：globalThis 优先，其次 undici。
 * 不新增依赖是硬约束（Node 22 起 WebSocket 是内置全局）。
 */
async function resolveWebSocketImpl() {
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  try {
    const mod = await import('undici');
    if (mod && typeof mod.WebSocket === 'function') return mod.WebSocket;
  } catch {
    /* undici 不可用：下面统一报错 */
  }
  throw new Error(
    `当前 Node ${process.version} 既没有全局 WebSocket，也拿不到 undici 的 WebSocket；` +
      `CDP 直连需要 Node >= 22（或用带 WebSocket 全局的运行时）`
  );
}

/** CDP 的 error.message 会带一长串堆栈尾巴，压成一行方便日志 */
function oneLine(msg) {
  return String(msg || '').split('\n')[0].slice(0, 300);
}

export class CdpConnection {
  constructor(ws, { timeoutMs = DEFAULT_TIMEOUT } = {}) {
    this.ws = ws;
    this.timeoutMs = timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.handlers = new Map(); // `${sessionId || '*'}\u0000${method}` -> [{ fn, once }]
    this.methodLog = []; // [{ method, sessionId, at, ms }] —— 验收证据：实际发出的方法清单
    this.closed = false;
    this.closeReason = '';
    this._onOpen = null;

    ws.addEventListener('message', (ev) => this._onMessage(ev));
    ws.addEventListener('close', () => this._onClose('socket closed'));
    ws.addEventListener('error', (ev) => {
      const msg = (ev && (ev.message || (ev.error && ev.error.message))) || 'socket error';
      this._onClose(msg);
    });
  }

  /**
   * 连上 CDP 端点。
   * @param {string} wsUrl 形如 ws://127.0.0.1:9301/devtools/browser/<id>
   * @param {{timeoutMs?:number}} [opts]
   * @returns {Promise<CdpConnection>}
   */
  static async connect(wsUrl, opts = {}) {
    const url = String(wsUrl || '').trim();
    if (!url) throw new Error('CdpConnection.connect: 缺少 wsUrl');
    if (!/^wss?:\/\//i.test(url)) {
      throw new Error(`CdpConnection.connect: 需要 ws:// 或 wss:// 端点，收到 ${url.slice(0, 80)}`);
    }
    const WS = await resolveWebSocketImpl();
    const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT;

    const ws = new WS(url);
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`CdpConnection.connect: ${timeoutMs}ms 内未连上 ${url}`));
      }, timeoutMs);
      timer.unref?.();

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener('error', (ev) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const m = (ev && (ev.message || (ev.error && ev.error.message))) || 'websocket error';
        reject(new Error(`CdpConnection.connect: ${oneLine(m)}（${url}）`));
      });
    });

    return new CdpConnection(ws, { timeoutMs });
  }

  /* ---------------------------------------------------------------- 命令 */

  /**
   * 发一条 CDP 命令。
   * @param {string} method 例 'Page.navigate'
   * @param {object} [params]
   * @param {string} [sessionId] 页面级会话；不传 = 浏览器级
   * @param {{timeoutMs?:number}} [opts]
   */
  send(method, params = {}, sessionId = '', opts = {}) {
    if (this.closed) {
      return Promise.reject(new Error(`CDP 连接已关闭，命令 ${method} 无法发送（${this.closeReason || 'closed'}）`));
    }
    const id = this.nextId++;
    const entry = { method, sessionId: sessionId || '', at: Date.now(), ms: 0 };
    this.methodLog.push(entry);

    const msg = { id, method, params: params || {} };
    if (sessionId) msg.sessionId = sessionId;

    const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : this.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 命令超时 ${timeoutMs}ms: ${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method, entry });
      try {
        this.ws.send(JSON.stringify(msg));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`CDP 发送失败 ${method}: ${oneLine(e.message)}`));
      }
    });
  }

  /* ---------------------------------------------------------------- 事件 */

  /**
   * 订阅 CDP 事件。
   * @param {string} method 事件名，例 'Page.loadEventFired'
   * @param {(params:object, msg:object)=>void} cb
   * @param {{sessionId?:string}} [opts] 不传 sessionId = 收所有会话（含浏览器级）
   * @returns {() => void} 取消订阅
   */
  on(method, cb, opts = {}) {
    const key = this._key(method, opts.sessionId);
    const list = this.handlers.get(key) || [];
    const rec = { fn: cb, once: false };
    list.push(rec);
    this.handlers.set(key, list);
    return () => {
      const cur = this.handlers.get(key);
      if (!cur) return;
      const i = cur.indexOf(rec);
      if (i >= 0) cur.splice(i, 1);
    };
  }

  once(method, cb, opts = {}) {
    const key = this._key(method, opts.sessionId);
    const list = this.handlers.get(key) || [];
    const rec = { fn: cb, once: true };
    list.push(rec);
    this.handlers.set(key, list);
    return () => {
      const cur = this.handlers.get(key);
      if (!cur) return;
      const i = cur.indexOf(rec);
      if (i >= 0) cur.splice(i, 1);
    };
  }

  /** 等一个事件（带超时），常用于 load / domcontent 之类的收口 */
  waitForEvent(method, { sessionId = '', timeoutMs = 0, predicate = null } = {}) {
    return new Promise((resolve, reject) => {
      let off = null;
      const timer = setTimeout(() => {
        if (off) off();
        reject(new Error(`等待 CDP 事件超时 ${timeoutMs || this.timeoutMs}ms: ${method}`));
      }, timeoutMs > 0 ? timeoutMs : this.timeoutMs);
      timer.unref?.();
      off = this.on(
        method,
        (params, msg) => {
          if (predicate && !predicate(params, msg)) return;
          clearTimeout(timer);
          off();
          resolve({ params, msg });
        },
        { sessionId }
      );
    });
  }

  _key(method, sessionId) {
    return `${sessionId || '*'}\u0000${method}`;
  }

  _dispatch(method, params, msg) {
    const sid = msg && msg.sessionId ? msg.sessionId : '';
    const targets = [];
    const exact = this.handlers.get(this._key(method, sid));
    if (exact) targets.push(...exact);
    if (sid) {
      const wild = this.handlers.get(this._key(method, ''));
      if (wild) targets.push(...wild);
    }
    for (const rec of targets) {
      if (rec.once) {
        const key = this._key(method, sid);
        const list = this.handlers.get(key);
        if (list) {
          const i = list.indexOf(rec);
          if (i >= 0) list.splice(i, 1);
        }
        const keyAll = this._key(method, '');
        const listAll = this.handlers.get(keyAll);
        if (listAll) {
          const j = listAll.indexOf(rec);
          if (j >= 0) listAll.splice(j, 1);
        }
      }
      try {
        rec.fn(params || {}, msg || {});
      } catch {
        /* 订阅方自己的异常不该打断协议循环 */
      }
    }
  }

  /* ------------------------------------------------------------ 内部循环 */

  _onMessage(ev) {
    let raw = ev && ev.data;
    if (typeof raw !== 'string') {
      try {
        raw = Buffer.from(raw).toString('utf8');
      } catch {
        return;
      }
    }
    let msg = null;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.id !== undefined && msg.id !== null) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (p.entry) p.entry.ms = Date.now() - p.entry.at;
      if (msg.error) {
        const err = new Error(`${p.method}: ${oneLine(msg.error.message || JSON.stringify(msg.error))}`);
        err.cdpCode = msg.error.code;
        err.cdpData = msg.error.data;
        p.reject(err);
      } else {
        p.resolve(msg.result || {});
      }
      return;
    }

    if (msg.method) this._dispatch(msg.method, msg.result || msg.params || {}, msg);
  }

  _onClose(reason) {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = oneLine(reason);
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`CDP 连接已断开，命令 ${p.method} 未完成（${this.closeReason}）`));
      this.pending.delete(id);
    }
    this._dispatch('Cdp.disconnected', { reason: this.closeReason }, {});
  }

  /* ---------------------------------------------------------------- 状态 */

  isConnected() {
    return !this.closed;
  }

  /** 实际发出的方法去重清单（验收证据：不能出现 Runtime 域的 enable / addBinding 命令） */
  methodSummary() {
    const seen = [];
    const count = new Map();
    for (const e of this.methodLog) {
      if (!count.has(e.method)) {
        count.set(e.method, 0);
        seen.push(e.method);
      }
      count.set(e.method, count.get(e.method) + 1);
    }
    return seen.map((m) => ({ method: m, count: count.get(m) }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = this.closeReason || 'client closed';
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(`CDP 连接已关闭，命令 ${p.method} 未完成`));
      this.pending.delete(id);
    }
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

export default CdpConnection;
