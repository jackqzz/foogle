/**
 * CdpContext —— 与旧驱动层同形状的 BrowserContext 假件。
 *
 * 它只做「浏览器级」的事情（cookies / 目标发现 / 建页 / init script / 路由 / 关闭），
 * 页面级动作全在 CdpPage。设计约束：
 *
 *   1) `pages()` 必须是**同步**的。业务代码里 `context.pages()[0]` 是同步取用，
 *      所以目标缓存得在 connect 阶段就热起来（Target.setDiscoverTargets +
 *      Target.getTargets），之后靠 targetCreated/targetDestroyed 事件维护。
 *   2) 域都按需开：`Fetch` 只有 `route()` 被调用时才开（二维码降级那一条支路），
 *      默认路径上一条都不开。`Runtime` 域全程不碰。
 *   3) `newCDPSession(page)` 复用页面已有的会话（`detach()` 退化成 no-op）。
 *      理由：业务侧在一个页面上会连续拿两次会话（UA override + 时区对齐），
 *      真去 attach 第二个会话只会多出 Target.attachToTarget 噪声，
 *      而 `detach()` 若真把页面会话拆了，页面就再也发不出命令了。
 */

import fs from 'node:fs';
import path from 'node:path';
import { CdpPage } from './page.js';

const DEFAULT_TIMEOUT = 45000;

/* ------------------------------------------------------------------ cookie */

/** CDP cookie → 旧驱动层格式（expires 单位同样是秒，-1 表示会话级） */
function toPwCookie(c) {
  const sameSite = c.sameSite === 'Strict' || c.sameSite === 'None' ? c.sameSite : c.sameSite === 'Lax' ? 'Lax' : 'Lax';
  return {
    name: String(c.name || ''),
    value: String(c.value === undefined || c.value === null ? '' : c.value),
    domain: String(c.domain || ''),
    path: String(c.path || '/'),
    expires: typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : -1,
    httpOnly: Boolean(c.httpOnly),
    secure: Boolean(c.secure),
    sameSite
  };
}

/** 旧驱动层格式 → CDP cookie（CDP 要求 url 或 domain+path 至少一组） */
function toCdpCookie(c) {
  const name = String(c.name || '');
  if (!name) throw new Error('addCookies: cookie 缺少 name');
  const out = {
    name,
    value: String(c.value === undefined || c.value === null ? '' : c.value)
  };
  if (c.url) {
    out.url = String(c.url);
  } else {
    if (!c.domain) throw new Error(`addCookies: cookie ${name} 既没有 url 也没有 domain`);
    out.domain = String(c.domain);
    out.path = String(c.path || '/');
  }
  if (typeof c.expires === 'number' && c.expires > 0) out.expires = c.expires;
  if (c.httpOnly !== undefined) out.httpOnly = Boolean(c.httpOnly);
  if (c.secure !== undefined) out.secure = Boolean(c.secure);
  if (c.sameSite) {
    const s = String(c.sameSite);
    out.sameSite = s === 'Strict' || s === 'None' ? s : 'Lax';
  }
  return out;
}

/** RFC6265 的 domain-match + path-match + secure 过滤（Storage.getCookies 返回全量，得自己筛） */
function cookieMatchesUrl(c, urlStr) {
  let u;
  try {
    u = new URL(String(urlStr));
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  const dom = String(c.domain || '').replace(/^\./, '').toLowerCase();
  if (!dom) return false;
  if (!(host === dom || host.endsWith(`.${dom}`))) return false;
  if (c.secure && u.protocol !== 'https:' && u.protocol !== 'wss:') return false;
  const cpath = String(c.path || '/');
  if (cpath === '/') return true;
  const p = u.pathname || '/';
  return p === cpath || p.startsWith(cpath.endsWith('/') ? cpath : `${cpath}/`);
}

/** URL/请求匹配：RegExp / 函数 / 字符串（含 * 走通配，否则按包含） */
function toMatcher(pattern) {
  if (pattern instanceof RegExp) return (u) => pattern.test(u);
  if (typeof pattern === 'function') return (u) => Boolean(pattern(u));
  const s = String(pattern);
  if (s.includes('*')) {
    const re = new RegExp(`^${s.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return (u) => re.test(u);
  }
  return (u) => String(u).includes(s);
}

/* ------------------------------------------------------------------ 主体 */

export class CdpContext {
  constructor(conn, { timeoutMs = DEFAULT_TIMEOUT } = {}) {
    this.conn = conn;
    this.timeoutMs = timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT;
    this.defaultTimeout = this.timeoutMs;
    this.initScripts = [];
    this.version = null;
    this._pages = new Map(); // targetId -> CdpPage
    this._attaching = new Map(); // targetId -> Promise<CdpPage>
    this._pageHandlers = [];
    this._routes = [];
    this._fetchPages = new Set();
    this._closed = false;
    this._browserFacade = null;
  }

  /* ---------------------------------------------------------------- 初始化 */

  async _init() {
    try {
      this.version = await this.conn.send('Browser.getVersion');
    } catch {
      this.version = null; // 有些精简实现没有这条，不致命
    }

    this.conn.on('Target.targetCreated', (p) => this._onTargetCreated(p));
    this.conn.on('Target.targetDestroyed', (p) => this._onTargetDestroyed(p));
    this.conn.on('Target.targetInfoChanged', (p) => this._onTargetInfoChanged(p));
    this.conn.on('Cdp.disconnected', () => {
      this._closed = true;
    });

    // pages() 必须同步，所以缓存得在这里先热起来
    await this.conn.send('Target.setDiscoverTargets', { discover: true });
    const res = await this.conn.send('Target.getTargets');
    for (const info of res.targetInfos || []) {
      if (info.type !== 'page') continue;
      await this._ensurePage(info).catch(() => {});
    }
    return this;
  }

  _onTargetCreated(payload) {
    const info = payload && payload.targetInfo;
    if (!info || info.type !== 'page') return;
    this._ensurePage(info)
      .then((page) => {
        for (const fn of this._pageHandlers) {
          try {
            fn(page);
          } catch {
            /* 订阅方异常不打断 */
          }
        }
      })
      .catch(() => {});
  }

  _onTargetDestroyed(payload) {
    const id = payload && payload.targetId;
    if (!id) return;
    const page = this._pages.get(id);
    if (!page) return;
    page._closed = true;
    this._forget(id);
  }

  _onTargetInfoChanged(payload) {
    const info = payload && payload.targetInfo;
    if (!info) return;
    const page = this._pages.get(info.targetId);
    if (page && info.url && info.url !== page._url) page._url = info.url;
  }

  /** 建/取一个页面壳：attach(flatten) → CdpPage → 补 init script + Page 域 */
  _ensurePage(info) {
    const targetId = info.targetId;
    if (!targetId) return Promise.reject(new Error('_ensurePage: 缺少 targetId'));
    const existing = this._pages.get(targetId);
    if (existing) return Promise.resolve(existing);
    const inflight = this._attaching.get(targetId);
    if (inflight) return inflight;

    const task = (async () => {
      let sessionId = '';
      // attach 可能因为目标正在创建而瞬时失败，重试一次再降级
      for (let attempt = 0; attempt < 2 && !sessionId; attempt++) {
        try {
          const r = await this.conn.send('Target.attachToTarget', { targetId, flatten: true });
          sessionId = r.sessionId || '';
        } catch (e) {
          if (attempt === 1) {
            // 已经被别处 attach 过（例如另一条连接先接管了）：退化成不带会话的壳，
            // 至少保证 pages() 里不出现空洞，页面命令会各自失败但不会炸整个流程。
            sessionId = '';
            void e;
          } else {
            await new Promise((r2) => setTimeout(r2, 100));
          }
        }
      }
      const page = new CdpPage(this, { targetId, sessionId, url: info.url || 'about:blank' });
      page.setDefaultTimeout(this.defaultTimeout);
      this._pages.set(targetId, page);
      this._attaching.delete(targetId);
      await page._prepare(this.initScripts).catch(() => {});
      if (this._routes.length) await this._enableFetchFor(page).catch(() => {});
      return page;
    })();

    this._attaching.set(targetId, task);
    task.catch(() => this._attaching.delete(targetId));
    return task;
  }

  _forget(targetId) {
    this._pages.delete(targetId);
    this._fetchPages.delete(targetId);
  }

  /* --------------------------------------------------------------- 页面面 */

  /** 同步：库里有几个 page 就是几个（旧驱动层的语义） */
  pages() {
    return [...this._pages.values()].filter((p) => !p.isClosed());
  }

  async newPage() {
    if (this._closed) throw new Error('newPage: context 已关闭');
    const r = await this.conn.send('Target.createTarget', { url: 'about:blank' });
    const targetId = r.targetId;
    if (!targetId) throw new Error('newPage: Target.createTarget 没返回 targetId');
    const page = await this._ensurePage({ targetId, type: 'page', url: 'about:blank' });
    return page;
  }

  /**
   * 订阅新页面。
   * 注意：为了让「浏览器自己开的页」（window.open / target=_blank）也能看见，
   * 这里依赖 _init 里已经打开的 Target.setDiscoverTargets —— 那是浏览器级通知，
   * 不产生任何页面可见的回声。
   */
  on(event, cb) {
    if (String(event) === 'page' && typeof cb === 'function') this._pageHandlers.push(cb);
    return this;
  }

  off(event, cb) {
    if (String(event) === 'page') {
      const i = this._pageHandlers.indexOf(cb);
      if (i >= 0) this._pageHandlers.splice(i, 1);
    }
    return this;
  }

  /* ------------------------------------------------------------ init 注入 */

  async addInitScript(arg) {
    let code = '';
    if (typeof arg === 'string') code = arg;
    else if (arg && typeof arg.content === 'string') code = arg.content;
    else if (arg && typeof arg.script === 'string') code = arg.script;
    else if (arg && arg.path) code = fs.readFileSync(String(arg.path), 'utf8');
    if (!code) throw new Error('addInitScript 需要 { content } / { path } 或字符串内容');
    this.initScripts.push(code);
    for (const page of this.pages()) {
      await page.addInitScriptSource(code).catch(() => {});
    }
    return this;
  }

  /* --------------------------------------------------------------- 会话面 */

  /**
   * 与旧驱动层同名的入口：业务代码用它发页面级 CDP（UA override / 时区 / init script）。
   * 复用页面现有会话；detach() 是 no-op（拆掉会话会让页面后续命令全部失败）。
   */
  async newCDPSession(pageOrWhatever) {
    const page = pageOrWhatever instanceof CdpPage ? pageOrWhatever : this.pages()[0];
    if (!page) throw new Error('newCDPSession: 当前 context 没有可用页面');
    return {
      _page: page,
      send: (method, params = {}, sessionId) =>
        sessionId ? this.conn.send(method, params, sessionId) : page._send(method, params),
      detach: async () => true
    };
  }

  /* ---------------------------------------------------------------- cookie */

  /** @param {string|string[]} [urls] 给了就按 RFC6265 过滤 */
  async cookies(urls) {
    const list = Array.isArray(urls) ? urls : urls ? [urls] : [];
    // Storage.getCookies 是浏览器级命令：不需要页面、不需要 Network 域
    const r = await this.conn.send('Storage.getCookies', {});
    let cookies = (r.cookies || []).map(toPwCookie);
    if (list.length) cookies = cookies.filter((c) => list.some((u) => cookieMatchesUrl(c, u)));
    return cookies;
  }

  async addCookies(list) {
    const arr = Array.isArray(list) ? list : [];
    if (!arr.length) return;
    const cookies = arr.map(toCdpCookie);
    await this.conn.send('Network.setCookies', { cookies });
  }

  async clearCookies() {
    await this.conn.send('Network.clearBrowserCookies');
  }

  /** 落盘成旧驱动层的 storageState 形状：{ cookies, origins: [] } */
  async storageState(opts = {}) {
    const cookies = await this.cookies();
    const state = { cookies, origins: [] };
    if (opts && opts.path) {
      const file = String(opts.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    }
    return state;
  }

  /* ---------------------------------------------------------------- 路由 */

  /**
   * 网络拦截。**只有走到这里才会开 Fetch 域** —— 默认路径（登录/邀请/支付）
   * 一条拦截都不装，所以也不会留下 Fetch 域的痕迹。
   * handler 拿到的是与旧驱动层同形状的 route 对象：request() / continue({headers}) / abort()。
   */
  async route(pattern, handler) {
    this._routes.push({ pattern, handler, match: toMatcher(pattern) });
    for (const page of this.pages()) await this._enableFetchFor(page).catch(() => {});
    return this;
  }

  async unroute(pattern, handler) {
    const i = this._routes.findIndex(
      (r) => r.pattern === pattern && (!handler || r.handler === handler)
    );
    if (i >= 0) this._routes.splice(i, 1);
    if (!this._routes.length) {
      for (const page of this.pages()) {
        if (!this._fetchPages.has(page.targetId)) continue;
        await page._send('Fetch.disable').catch(() => {});
        this._fetchPages.delete(page.targetId);
      }
    }
    return this;
  }

  async _enableFetchFor(page) {
    if (!page || this._fetchPages.has(page.targetId)) return;
    this._fetchPages.add(page.targetId);
    // 先挂监听再 enable：enable 之后可能立刻就来 requestPaused，晚挂会漏一个请求
    this.conn.on(
      'Fetch.requestPaused',
      (p, msg) => this._onRequestPaused(p, msg),
      { sessionId: page.sessionId }
    );
    await page._send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  }

  _onRequestPaused(p, msg) {
    const sessionId = (msg && msg.sessionId) || '';
    const requestId = p && p.requestId;
    const request = (p && p.request) || {};
    const url = String(request.url || '');

    const continueReq = (headers) => {
      const params = { requestId };
      if (headers) {
        params.headers = Object.keys(headers).map((k) => ({ name: k, value: String(headers[k]) }));
      }
      return this.conn.send('Fetch.continueRequest', params, sessionId).catch(() => {});
    };

    const hit = this._routes.find((r) => {
      try {
        return r.match(url);
      } catch {
        return false;
      }
    });
    if (!hit) {
      continueReq();
      return;
    }

    const route = {
      request: () => ({
        url: () => url,
        method: () => String(request.method || 'GET'),
        headers: () => ({ ...(request.headers || {}) }),
        postData: () => request.postData,
        resourceType: () => String(p.resourceType || '')
      }),
      continue: async (over = {}) => continueReq(over && over.headers),
      abort: async () =>
        this.conn
          .send('Fetch.failRequest', { requestId, errorReason: 'Failed' }, sessionId)
          .catch(() => {})
    };

    Promise.resolve()
      .then(() => hit.handler(route))
      .catch(() => continueReq());
  }

  /* ---------------------------------------------------------------- 生命周期 */

  setDefaultTimeout(ms) {
    const n = Number(ms);
    if (Number.isFinite(n) && n > 0) {
      this.defaultTimeout = n;
      for (const p of this.pages()) p.setDefaultTimeout(n);
    }
    return this;
  }

  getDefaultTimeout() {
    return this.defaultTimeout;
  }

  isConnected() {
    return !this._closed && this.conn.isConnected();
  }

  /** 让 `session.browser?.()` / `context.browser().isConnected()` 都成立 */
  browser() {
    if (!this._browserFacade) {
      this._browserFacade = {
        isConnected: () => this.isConnected(),
        version: () => this.version,
        close: () => this.close(),
        contexts: () => [this],
        newContext: async () => this
      };
    }
    return this._browserFacade;
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    try {
      await this.conn.send('Browser.close', {}, { timeoutMs: 5000 });
    } catch {
      /* 浏览器可能已经没了 */
    }
    this.conn.close();
    this._pages.clear();
    this._attaching.clear();
  }
}

export default CdpContext;
