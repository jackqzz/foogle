/**
 * CdpPage / CdpLocator —— 与旧驱动层同形状的页面/定位器假件。
 *
 * 目标：`src/google/**` 一行都不改，让业务代码以为还在用原来那套
 *   `page.goto / page.locator(...).first().click() / locator.fill() / page.evaluate()`
 * 实际底下只有命令式 CDP。
 *
 * 三条硬规矩（这一层存在的理由）：
 *   1) `Runtime` 域永不 enable、永不 addBinding。要读页面就单发 `Runtime.evaluate`
 *      —— 命令不依赖 domain enable，不开 domain 就没有可被页面感知的回声。
 *   2) 其它域都**按需**开：`Network.enable` 只在你订阅 request/response 时开，
 *      `Fetch.enable` 只在 `context.route()` 时开。默认路径上只开 `Page`（见下）。
 *   3) `Page.enable` 是唯一常开的域。原因很实际：`page.url()` 在业务代码里是
 *      **同步**调用（`isQrChallengeUrl(page.url())`、`probeLogin` 里都这么用），
 *      同步返回值只能来自缓存，而缓存必须由 `Page.frameNavigated` /
 *      `Page.navigatedWithinDocument` 事件维护。没有它，url() 会停在旧值上。
 *      `Page.enable` 只是让浏览器往客户端推导航通知，页面 JS 侧不可观测。
 *
 * 选择器翻译（旧驱动层的扩展语法 → querySelectorAll + JS 过滤）：
 *   - `css=`前缀剥掉，交给原生 CSS
 *   - `:has-text("x")` / `:text("x")` → 命中元素 innerText 归一化后 contains
 *   - `:text-is("x")` → 归一化后全等
 *   - `:visible` → 有非空 bounding box 且 visibility≠hidden（与旧驱动层判据一致，
 *     **不**看 opacity —— 旧驱动层也认为 opacity:0 可见，照抄以免行为漂移）
 *   - `:not(...)`：内层是纯 CSS 就原样交给浏览器；内层带上面这些扩展就自己算否定
 *   - 顶层逗号切分（尊重括号/引号）→ 多组选择器取并集去重
 */

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_TIMEOUT = 45000;
const POLL_MS = 120;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ==================================================================== *
 * 选择器翻译
 * ==================================================================== */

/** 按顶层分隔符切分（不切括号/引号里的） */
function splitTopLevel(input, sep = ',') {
  const out = [];
  let cur = '';
  let depth = 0;
  let quote = '';
  const src = String(input);
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') {
        cur += src[++i] ?? '';
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '(' || ch === '[') depth++;
    if (ch === ')' || ch === ']') depth--;
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** 从 openIdx（指向 '(' ）找配对的 ')' */
function findClose(src, openIdx) {
  let depth = 0;
  let quote = '';
  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return src.length - 1;
}

function unquote(raw) {
  const s = String(raw).trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\(['"\\])/g, '$1');
  }
  return s;
}

const PW_EXT_RE = /^:has-text\(|^:text-is\(|^:text\(|^:visible\b|^:not\(/;

/** 单个复合选择器 → { css, text, exactText, visible, excludes } */
function parseCompound(raw) {
  let s = String(raw).trim();
  if (/^css=/i.test(s)) s = s.slice(4);
  let text = null;
  let exactText = null;
  let visible = false;
  const excludes = [];
  let css = '';
  let i = 0;
  while (i < s.length) {
    const m = PW_EXT_RE.exec(s.slice(i));
    if (!m) {
      css += s[i];
      i++;
      continue;
    }
    const token = m[0];
    if (token === ':visible') {
      visible = true;
      i += token.length;
      continue;
    }
    const openIdx = i + token.length - 1; // '(' 的位置
    const closeIdx = findClose(s, openIdx);
    const inner = s.slice(openIdx + 1, closeIdx);
    if (token === ':has-text(' || token === ':text(') {
      text = unquote(inner);
    } else if (token === ':text-is(') {
      exactText = unquote(inner);
    } else if (token === ':not(') {
      if (/:(has-text|text|text-is|visible)\b/.test(inner)) {
        for (const part of splitTopLevel(inner)) excludes.push(parseCompound(part));
      } else {
        css += s.slice(i, closeIdx + 1); // 纯 CSS 的 :not() 原样保留
      }
    }
    i = closeIdx + 1;
  }
  return { css: css.trim(), text, exactText, visible, excludes };
}

/** 整条选择器 → 组数组 */
function parseSelector(selector) {
  const parts = splitTopLevel(selector);
  const groups = (parts.length ? parts : ['*']).map(parseCompound);
  return groups.length ? groups : [{ css: '*', text: null, exactText: null, visible: false, excludes: [] }];
}

/**
 * 注入到每次 evaluate 里的查询实现。
 * 时间/命中判据全部和旧驱动层对齐，改这里等于改业务语义，谨慎。
 */
const QUERY_SRC = `
const __NORM = (s) => String(s === null || s === undefined ? '' : s).replace(/\\s+/g, ' ').trim().toLowerCase();
const __VIS = (el) => {
  if (!el || typeof el.getBoundingClientRect !== 'function') return false;
  if (el.isConnected === false) return false;
  const cs = getComputedStyle(el);
  if (cs.visibility === 'hidden' || cs.display === 'none') return false;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0;
};
const __TEXTOF = (el) => __NORM(el.innerText !== undefined && el.innerText !== '' ? el.innerText : el.textContent);
const __matchEx = (el, ex) => {
  if (ex.visible && __VIS(el)) return true;
  if (ex.text !== null && ex.text !== undefined && __TEXTOF(el).indexOf(__NORM(ex.text)) >= 0) return true;
  if (ex.exactText !== null && ex.exactText !== undefined && __TEXTOF(el) === __NORM(ex.exactText)) return true;
  return false;
};
const __pwQueryInAll = (roots, groups, index) => {
  const out = [];
  const scan = (root, g) => {
    let list;
    try { list = Array.prototype.slice.call((root || document).querySelectorAll(g.css || '*')); } catch (e) { return; }
    for (const el of list) {
      if (g.visible && !__VIS(el)) continue;
      if (g.text !== null && g.text !== undefined && __TEXTOF(el).indexOf(__NORM(g.text)) < 0) continue;
      if (g.exactText !== null && g.exactText !== undefined && __TEXTOF(el) !== __NORM(g.exactText)) continue;
      let bad = false;
      const exs = g.excludes || [];
      for (let k = 0; k < exs.length; k++) { if (__matchEx(el, exs[k])) { bad = true; break; } }
      if (bad) continue;
      if (out.indexOf(el) < 0) out.push(el);
    }
  };
  for (const g of groups) for (const root of roots) scan(root, g);
  if (index === null || index === undefined) return out;
  const i = index < 0 ? out.length + index : index;
  return out[i] ? [out[i]] : [];
};
`;

/* ==================================================================== *
 * CdpLocator
 * ==================================================================== */

export class CdpLocator {
  /**
   * @param {CdpPage} page
   * @param {string} selector
   * @param {number|null} index null = 整组（count 用），动作默认取 0
   * @param {CdpLocator|null} parent 嵌套 locator 的父级（`sel.locator('option')`）
   */
  constructor(page, selector, index = null, parent = null) {
    this._page = page;
    this._selector = String(selector);
    this._index = index;
    this._parent = parent;
  }

  /** 生成一段在页面里跑的表达式：__roots/__els/__el/__idx 就位，body 自己 return */
  _expr(body) {
    const levels = [];
    for (let cur = this._parent; cur; cur = cur._parent) levels.unshift(cur);
    const parts = ['(() => {', QUERY_SRC, 'let __roots = [document];'];
    for (const lv of levels) {
      const idx = lv._index === null || lv._index === undefined ? 'null' : String(lv._index);
      parts.push(`__roots = __pwQueryInAll(__roots, ${JSON.stringify(parseSelector(lv._selector))}, ${idx});`);
    }
    parts.push(`const __els = __pwQueryInAll(__roots, ${JSON.stringify(parseSelector(this._selector))}, null);`);
    parts.push(`const __idx = ${this._index === null || this._index === undefined ? 0 : this._index};`);
    parts.push('const __el = __els[__idx];');
    parts.push(body);
    parts.push('})()');
    return parts.join('\n');
  }

  _eval(body) {
    return this._page._eval(this._expr(body));
  }

  toString() {
    return `CdpLocator(${this._selector}${this._index === null ? '' : `[${this._index}]`})`;
  }

  /* -------------------------------------------------------------- 定位链 */

  first() {
    return new CdpLocator(this._page, this._selector, 0, this._parent);
  }

  nth(i) {
    const n = Number(i);
    if (!Number.isFinite(n)) throw new Error(`locator.nth: 需要数字，收到 ${String(i)}`);
    return new CdpLocator(this._page, this._selector, n, this._parent);
  }

  /** 嵌套：`sel.locator('option')` —— 在父元素范围内查 */
  locator(sub) {
    return new CdpLocator(this._page, String(sub), null, this);
  }

  async count() {
    const n = await this._eval('return __els.length;');
    return Number(n) || 0;
  }

  /* ------------------------------------------------------------ 状态查询 */

  async waitFor({ state = 'visible', timeout } = {}) {
    const ms = timeout === undefined || timeout === null ? this._page._defaultTimeout : timeout;
    const deadline = Date.now() + ms;
    let test;
    if (state === 'visible') test = 'return !!__el && __VIS(__el);';
    else if (state === 'attached') test = 'return !!__el;';
    else if (state === 'hidden') test = 'return !(__el && __VIS(__el));';
    else if (state === 'detached') test = 'return !__el;';
    else throw new Error(`locator.waitFor: 不支持的 state=${state}`);
    let lastErr = null;
    for (;;) {
      try {
        if (await this._eval(test)) return;
        lastErr = null;
      } catch (e) {
        lastErr = e; // 导航中 execution context 被销毁：当「还没到」继续等
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `locator.waitFor: 等待 ${state} 超时 ${ms}ms（${this._selector}）${lastErr ? `: ${lastErr.message}` : ''}`
        );
      }
      await sleep(Math.min(POLL_MS, Math.max(30, deadline - Date.now())));
    }
  }

  async isVisible() {
    try {
      return Boolean(await this._eval('return !!__el && __VIS(__el);'));
    } catch {
      return false;
    }
  }

  async isChecked() {
    return Boolean(await this._eval('return !!__el && __el.checked === true;'));
  }

  async inputValue() {
    return String(await this._eval("return __el && 'value' in __el ? String(__el.value) : '';"));
  }

  async textContent() {
    const v = await this._eval('return __el ? __el.textContent : null;');
    return v === undefined ? null : v;
  }

  async innerText() {
    const v = await this._eval('return __el ? __el.innerText : null;');
    return v === undefined ? null : v;
  }

  /** 在匹配到的整组元素上跑一个函数（付款页读 option 的 value 用） */
  async evaluateAll(fn) {
    if (typeof fn !== 'function') throw new Error('locator.evaluateAll: 需要函数');
    return this._eval(`return (${fn.toString()})(__els);`);
  }

  /* ---------------------------------------------------------------- 动作 */

  async click(opts = {}) {
    const timeout = opts.timeout === undefined || opts.timeout === null ? this._page._defaultTimeout : opts.timeout;
    await this.waitFor({ state: 'visible', timeout });
    const box = await this._eval(`
      const el = __el;
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
    `);
    if (!box) throw new Error(`locator.click: 元素不存在（${this._selector}）`);
    const x = Math.round(box.x);
    const y = Math.round(box.y);
    await this._page.mouse.click(x, y, { delay: opts.delay || 0 });
    return null;
  }

  async fill(value) {
    const text = value === undefined || value === null ? '' : String(value);
    const outcome = await this._eval(`
      const el = __el;
      if (!el) return 'missing';
      if (typeof el.focus === 'function') el.focus();
      const canValue = 'value' in el;
      if (${JSON.stringify(text)} === '') {
        if (canValue) el.value = '';
        else el.textContent = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'cleared';
      }
      if (canValue) {
        if (typeof el.select === 'function') el.select();
        return 'ready';
      }
      // contenteditable：没有 value，直接写文本再派发事件
      el.textContent = ${JSON.stringify(text)};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return 'typed';
    `);
    if (outcome === 'missing') throw new Error(`locator.fill: 元素不存在（${this._selector}）`);
    if (outcome === 'ready') await this._page.keyboard.insertText(text);
    return null;
  }

  /**
   * 逐字符输入。业务侧用它触发前端逐键校验，所以不能一次 insertText 全塞。
   * 走 `Input.insertText`（会产生 beforeinput/input 事件）；不发 keydown/keyup，
   * 这是与旧驱动层的已知差异（见回报「没模拟到位」）。
   */
  async type(text, opts = {}) {
    const s = String(text === undefined || text === null ? '' : text);
    const delay = Number(opts.delay) || 0;
    await this._eval('if (__el && typeof __el.focus === "function") { __el.focus(); } return true;');
    for (const ch of s) {
      await this._page.keyboard.insertText(ch);
      if (delay > 0) await sleep(delay);
    }
    return null;
  }

  async check(opts = {}) {
    const checked = await this.isChecked().catch(() => false);
    if (!checked) await this.click({ timeout: opts.timeout });
    return null;
  }

  async uncheck(opts = {}) {
    const checked = await this.isChecked().catch(() => false);
    if (checked) await this.click({ timeout: opts.timeout });
    return null;
  }

  async selectOption(values) {
    const want = Array.isArray(values) ? values.map(String) : [String(values)];
    const picked = await this._eval(`
      const el = __el;
      if (!el) return null;
      const want = ${JSON.stringify(want)};
      const opts = Array.prototype.slice.call(el.options || []);
      const hit = opts.find((o) => want.indexOf(String(o.value)) >= 0) ||
                  opts.find((o) => want.indexOf(String(o.label)) >= 0) ||
                  opts.find((o) => want.indexOf(String(o.text).trim()) >= 0);
      if (!hit) return [];
      el.value = hit.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return Array.prototype.slice.call(el.selectedOptions || []).map((o) => o.value);
    `);
    if (picked === null) throw new Error(`locator.selectOption: 元素不存在（${this._selector}）`);
    return picked;
  }
}

/* ==================================================================== *
 * CdpPage
 * ==================================================================== */

export class CdpPage {
  constructor(context, { targetId, sessionId, url = 'about:blank' } = {}) {
    this._context = context;
    this._conn = context.conn;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this._url = url || 'about:blank';
    this._closed = false;
    this._defaultTimeout = context.defaultTimeout || DEFAULT_TIMEOUT;
    this._listeners = new Map();
    this._pageDomain = false;
    this._networkDomain = false;
    this._initScripts = [];
    this.keyboard = new CdpKeyboard(this);
    this.mouse = new CdpMouse(this);
    this._wire();
  }

  /* ------------------------------------------------------------ 协议封装 */

  _send(method, params = {}, opts = {}) {
    return this._conn.send(method, params, this.sessionId, opts);
  }

  _emit(name, payload) {
    const list = this._listeners.get(name) || [];
    for (const fn of list) {
      try {
        fn(payload);
      } catch {
        /* 订阅方异常不打断协议循环 */
      }
    }
  }

  _wire() {
    const sid = { sessionId: this.sessionId };
    this._conn.on(
      'Page.frameNavigated',
      (p) => {
        if (p && p.frame && !p.frame.parentId) this._url = p.frame.url || this._url;
      },
      sid
    );
    this._conn.on(
      'Page.navigatedWithinDocument',
      (p) => {
        if (p && p.url) this._url = p.url;
      },
      sid
    );
    this._conn.on('Page.loadEventFired', () => this._emit('load', undefined), sid);
    this._conn.on('Page.javascriptDialogOpening', (p) => {
      // 自动收掉 alert/confirm/beforeunload，否则页面会卡住（旧驱动层也不弹窗）
      this._send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      void p;
    }, sid);
    this._conn.on('Network.requestWillBeSent', (p) => this._emit('request', p && p.request), sid);
    this._conn.on(
      'Network.responseReceived',
      (p) => this._emit('response', p && p.response),
      sid
    );
  }

  async _enablePageDomain() {
    if (this._pageDomain) return;
    await this._send('Page.enable');
    this._pageDomain = true;
  }

  async _enableNetwork() {
    if (this._networkDomain) return;
    await this._send('Network.enable');
    this._networkDomain = true;
  }

  /** attach 之后由 context 调用：开 Page 域（同步 url() 的前提）+ 补 init script */
  async _prepare(initScripts = []) {
    try {
      await this._enablePageDomain();
    } catch {
      /* 拿不到 Page 域不致命：url() 会停在缓存值 */
    }
    for (const src of initScripts) {
      await this.addInitScriptSource(src).catch(() => {});
    }
    try {
      const href = await this._eval('return String(location.href);', { timeoutMs: 4000 });
      if (href) this._url = href;
    } catch {
      /* about:blank 竞态：保持缓存 */
    }
    return this;
  }

  async addInitScriptSource(source) {
    const src = String(source || '');
    if (!src) return false;
    this._initScripts.push(src);
    // 项目实测：Page.enable 不先开的话，这个注册会「成功」但永不执行
    await this._enablePageDomain();
    await this._send('Page.addScriptToEvaluateOnNewDocument', { source: src });
    return true;
  }

  /* ---------------------------------------------------------------- 求值 */

  async _eval(expression, opts = {}) {
    let expr = String(expression);
    // 容错：内部有些地方会写裸语句（`return document.readyState`），
    // Runtime.evaluate 按表达式求值，裸 return 会直接 SyntaxError（Illegal return statement）。
    // 这里统一包一层箭头函数，省得每个调用点都记着加 IIFE。
    if (/^\s*return\b/.test(expr)) expr = `(() => { ${expr} })()`;
    const r = await this._send(
      'Runtime.evaluate',
      {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
        includeCommandLineAPI: false
      },
      opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}
    );
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      const raw =
        (d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluate 执行失败';
      const err = new Error(String(raw).split('\n')[0].slice(0, 300));
      err.stack = String(raw);
      throw err;
    }
    const res = r.result || {};
    if ('value' in res) return res.value;
    if (res.unserializableValue) {
      const u = String(res.unserializableValue);
      if (u === 'NaN') return NaN;
      if (u === 'Infinity') return Infinity;
      if (u === '-Infinity') return -Infinity;
      if (u === '-0') return -0;
      return u;
    }
    if (res.type === 'undefined') return undefined;
    return undefined;
  }

  /**
   * 页面内求值。
   * 函数形态：`(fn)(arg1, arg2)` —— 参数一律 JSON.stringify 进字面量，
   * 这样 DOM 元素之外的一切都能传；异步函数由 awaitPromise 收口。
   */
  async evaluate(fnOrStr, ...args) {
    let expr;
    if (typeof fnOrStr === 'function') {
      const src = fnOrStr.toString();
      const argSrc = args.length
        ? args
            .map((a) => {
              if (a === undefined) return 'undefined';
              if (typeof a === 'function') return `(${a.toString()})`;
              try {
                return JSON.stringify(a);
              } catch {
                return 'undefined';
              }
            })
            .join(', ')
        : '';
      expr = `(${src})(${argSrc})`;
    } else {
      expr = String(fnOrStr);
    }
    return this._eval(expr);
  }

  /* ---------------------------------------------------------------- 导航 */

  async _waitReady(state, deadline) {
    const want = state === 'load' || state === 'networkidle' ? 'complete' : 'interactive';
    for (;;) {
      try {
        const rs = String(await this._eval('return document.readyState;'));
        if (rs === 'complete') return;
        if (want === 'interactive' && rs === 'interactive') return;
      } catch {
        /* 导航中 execution context 会短暂销毁：当「还没好」 */
      }
      if (Date.now() >= deadline) {
        throw new Error(`page.goto: Timeout 超过（waitUntil=${state}）`);
      }
      await sleep(POLL_MS);
    }
  }

  async goto(url, opts = {}) {
    const timeout = opts.timeout === undefined || opts.timeout === null ? this._defaultTimeout : opts.timeout;
    const waitUntil = opts.waitUntil || 'load';
    const deadline = Date.now() + timeout;
    const target = String(url);
    const r = await this._send('Page.navigate', { url: target }, { timeoutMs: timeout });
    if (r.errorText) throw new Error(`${r.errorText} at ${target}`);
    this._url = target;
    if (waitUntil === 'commit') return null;
    await this._waitReady(waitUntil, deadline);
    if (waitUntil === 'networkidle') await sleep(300);
    try {
      const href = await this._eval('return String(location.href);', { timeoutMs: 3000 });
      if (href) this._url = href;
    } catch {
      /* 保持缓存 */
    }
    return null;
  }

  async reload(opts = {}) {
    const timeout = opts.timeout === undefined || opts.timeout === null ? this._defaultTimeout : opts.timeout;
    const waitUntil = opts.waitUntil || 'load';
    await this._send('Page.reload', { ignoreCache: false }, { timeoutMs: timeout });
    if (waitUntil === 'commit') return null;
    await this._waitReady(waitUntil, Date.now() + timeout);
    return null;
  }

  async goBack(opts = {}) {
    const timeout = opts.timeout === undefined || opts.timeout === null ? this._defaultTimeout : opts.timeout;
    const waitUntil = opts.waitUntil || 'load';
    const hist = await this._send('Page.getNavigationHistory');
    const entries = hist.entries || [];
    const idx = Number(hist.currentIndex) || 0;
    if (idx <= 0 || !entries[idx - 1]) return null;
    await this._send('Page.navigateToHistoryEntry', { entryId: entries[idx - 1].id });
    await this._waitReady(waitUntil, Date.now() + timeout);
    try {
      const href = await this._eval('return String(location.href);', { timeoutMs: 3000 });
      if (href) this._url = href;
    } catch {
      /* 保持缓存 */
    }
    return null;
  }

  async goForward(opts = {}) {
    const timeout = opts.timeout === undefined || opts.timeout === null ? this._defaultTimeout : opts.timeout;
    const waitUntil = opts.waitUntil || 'load';
    const hist = await this._send('Page.getNavigationHistory');
    const entries = hist.entries || [];
    const idx = Number(hist.currentIndex) || 0;
    if (!entries[idx + 1]) return null;
    await this._send('Page.navigateToHistoryEntry', { entryId: entries[idx + 1].id });
    await this._waitReady(waitUntil, Date.now() + timeout);
    return null;
  }

  async waitForLoadState(state = 'load', opts = {}) {
    const timeout = opts.timeout === undefined || opts.timeout === null ? this._defaultTimeout : opts.timeout;
    await this._waitReady(state === 'networkidle' ? 'load' : state, Date.now() + timeout);
    return null;
  }

  /**
   * 同步返回缓存 URL（业务代码就是当同步用的）。
   * 缓存由 Page.frameNavigated / navigatedWithinDocument 维护，goto/reload/goBack 也会补写。
   */
  url() {
    return this._url;
  }

  async title() {
    try {
      return String(await this._eval('return document.title || "";'));
    } catch {
      return '';
    }
  }

  async waitForURL(pattern, opts = {}) {
    const timeout = opts.timeout === undefined || opts.timeout === null ? this._defaultTimeout : opts.timeout;
    const deadline = Date.now() + timeout;
    const match = toUrlMatcher(pattern);
    for (;;) {
      let u = this._url;
      try {
        const live = await this._eval('return String(location.href);');
        if (live) {
          u = String(live);
          this._url = u;
        }
      } catch {
        /* 导航中：用缓存 */
      }
      if (match(u)) return null;
      if (Date.now() >= deadline) {
        throw new Error(`page.waitForURL: 超时 ${timeout}ms（当前 ${u}）`);
      }
      await sleep(POLL_MS);
    }
  }

  /* ---------------------------------------------------------------- 截图 */

  async screenshot(opts = {}) {
    const params = { format: opts.type === 'jpeg' ? 'jpeg' : 'png' };
    if (opts.type === 'jpeg' && opts.quality) params.quality = opts.quality;
    if (opts.fullPage) {
      try {
        const m = await this._send('Page.getLayoutMetrics');
        const cs = m.cssContentSize || m.contentSize;
        if (cs && cs.width && cs.height) {
          params.clip = { x: 0, y: 0, width: Math.ceil(cs.width), height: Math.ceil(cs.height), scale: 1 };
          params.captureBeyondViewport = true;
        }
      } catch {
        params.captureBeyondViewport = true;
      }
    }
    const r = await this._shotWithRetry(params, opts);
    const buf = Buffer.from(String(r.data || ''), 'base64');
    if (opts.path) {
      const file = String(opts.path);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, buf);
    }
    return buf;
  }

  /**
   * captureScreenshot 偶发挂住（渲染进程繁忙 / 有页面还在狂拉资源时见过），
   * 所以给它一个较短的首次预算，失败后换 fromSurface:false 再试一次 —— 后者走渲染器
   * 而不是合成器表面，headless 下更稳。
   */
  async _shotWithRetry(params, opts) {
    const budget = Math.min(Number(opts.timeout) > 0 ? Number(opts.timeout) : 15000, 20000);
    try {
      return await this._send('Page.captureScreenshot', params, { timeoutMs: budget });
    } catch (e) {
      const r = await this._send(
        'Page.captureScreenshot',
        { ...params, fromSurface: false },
        { timeoutMs: budget }
      ).catch(() => {
        throw new Error(`screenshot 失败: ${e.message}`);
      });
      return r;
    }
  }

  /* -------------------------------------------------------------- 事件订阅 */

  on(event, cb) {
    if (typeof cb !== 'function') return this;
    const name = String(event);
    const list = this._listeners.get(name) || [];
    list.push(cb);
    this._listeners.set(name, list);
    if (name === 'request' || name === 'response') {
      // 只在有人真的订阅时才开 Network 域：默认路径不该有这条命令
      this._enableNetwork().catch(() => {});
    }
    return this;
  }

  off(event, cb) {
    const list = this._listeners.get(String(event));
    if (!list) return this;
    const i = list.indexOf(cb);
    if (i >= 0) list.splice(i, 1);
    return this;
  }

  once(event, cb) {
    const wrap = (payload) => {
      this.off(event, wrap);
      cb(payload);
    };
    return this.on(event, wrap);
  }

  /* ---------------------------------------------------------------- 其它 */

  setDefaultTimeout(ms) {
    const n = Number(ms);
    if (Number.isFinite(n) && n > 0) this._defaultTimeout = n;
    return this;
  }

  getDefaultTimeout() {
    return this._defaultTimeout;
  }

  async waitForTimeout(ms) {
    await sleep(Number(ms) || 0);
  }

  async bringToFront() {
    await this._send('Page.bringToFront');
    return null;
  }

  async setViewportSize(size) {
    const w = Number(size && size.width) || 1280;
    const h = Number(size && size.height) || 800;
    await this._send('Emulation.setDeviceMetricsOverride', {
      width: w,
      height: h,
      deviceScaleFactor: 1,
      mobile: false
    });
    return null;
  }

  locator(selector) {
    return new CdpLocator(this, selector);
  }

  isClosed() {
    return this._closed || this._conn.closed;
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    this._emit('close', undefined);
    try {
      await this._conn.send('Target.closeTarget', { targetId: this.targetId });
    } catch {
      /* 目标可能已经被关掉 */
    }
    if (this._context) this._context._forget(this.targetId);
  }

  context() {
    return this._context;
  }
}

/* ==================================================================== *
 * 输入设备
 * ==================================================================== */

class CdpKeyboard {
  constructor(page) {
    this._page = page;
  }

  /** 只发 Input.insertText：不改剪贴板、不产生 keydown（已知差异，见回报） */
  async insertText(text) {
    await this._page._send('Input.insertText', { text: String(text) });
    return null;
  }

  async type(text) {
    return this.insertText(text);
  }

  async press(key) {
    const map = {
      Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
      Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
      Escape: { key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 },
      Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
      ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 },
      ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 }
    };
    const d = map[key];
    if (!d) throw new Error(`keyboard.press: 未映射按键 ${key}`);
    const base = { key: d.key, code: d.code, windowsVirtualKeyCode: d.windowsVirtualKeyCode, nativeVirtualKeyCode: d.windowsVirtualKeyCode };
    await this._page._send('Input.dispatchKeyEvent', { type: d.text ? 'keyDown' : 'rawKeyDown', ...base, ...(d.text ? { text: d.text, unmodifiedText: d.text } : {}) });
    await this._page._send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    return null;
  }
}

class CdpMouse {
  constructor(page) {
    this._page = page;
  }

  async click(x, y, opts = {}) {
    const px = Math.round(Number(x) || 0);
    const py = Math.round(Number(y) || 0);
    await this._page._send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: px,
      y: py,
      button: 'none',
      buttons: 0
    });
    await this._page._send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: px,
      y: py,
      button: 'left',
      buttons: 1,
      clickCount: 1
    });
    const delay = Number(opts.delay) || 0;
    if (delay > 0) await sleep(delay);
    await this._page._send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: px,
      y: py,
      button: 'left',
      buttons: 0,
      clickCount: 1
    });
    return null;
  }

  async move(x, y) {
    await this._page._send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: Math.round(Number(x) || 0),
      y: Math.round(Number(y) || 0),
      button: 'none',
      buttons: 0
    });
    return null;
  }
}

/* ==================================================================== *
 * 工具
 * ==================================================================== */

/** URL 匹配：RegExp / 函数 / 字符串（含 * 走通配，否则按包含） */
function toUrlMatcher(pattern) {
  if (pattern instanceof RegExp) return (u) => pattern.test(u);
  if (typeof pattern === 'function') return (u) => Boolean(pattern(u));
  const s = String(pattern);
  if (s.includes('*')) {
    const re = new RegExp(`^${s.split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return (u) => re.test(u);
  }
  return (u) => String(u).includes(s);
}

export { parseSelector, splitTopLevel };
export default CdpPage;
