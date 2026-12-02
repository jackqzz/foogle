/**
 * SMSBower 取号 / 接码客户端
 *
 * 文档：https://smsbower.app/cn/api?page=client
 * 端点：https://smsbower.page/stubs/handler_api.php（GET 或 POST，参数同名）
 *
 * 动作与返回：
 *   getBalance                          → ACCESS_BALANCE:<余额>
 *   getNumber  service country maxPrice → ACCESS_NUMBER:<激活ID>:<号码>
 *   getStatus  id                       → STATUS_WAIT_CODE | STATUS_WAIT_RETRY:<上一个码>
 *                                         | STATUS_CANCEL | STATUS_OK:<验证码>
 *   setStatus  id status                → ACCESS_READY | ACCESS_RETRY_GET
 *                                         | ACCESS_ACTIVATION | ACCESS_CANCEL
 *                                         status: 1=号码就绪 3=再要一条 6=完成 8=取消
 *   getPrices  service country          → JSON {国家:{服务:{cost,count}}}
 *   getServicesList                     → JSON {status,services:[{code,name}]}
 *
 * 设计要点：
 *   - api_key 只以掩码形式进日志（`abcd***wxyz`），永不落盘、不进 artifacts；
 *   - 所有错误码归一到 `SmsError.code`，调用方按 code 决定「重试 / 取消 / 换号」；
 *   - 取号即锁定资金，任何异常路径都必须能走到 cancel（status=8）退款。
 */

import { config, abs } from '../config.js';
import { logger } from '../util/log.js';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_BASE = 'https://smsbower.page/stubs/handler_api.php';
/** 平台硬规则：取号后 2 分钟内不允许取消，早取消会被 EARLY_CANCEL_DENIED 拒掉、钱不退 */
const EARLY_CANCEL_MS = 120000;

const mask = (v) => (!v ? '' : v.length <= 8 ? '***' : `${v.slice(0, 4)}***${v.slice(-4)}`);

export class SmsError extends Error {
  constructor(code, message, raw = '') {
    super(message || code);
    this.name = 'SmsError';
    this.code = code;
    this.raw = raw;
  }
}

/** 服务端错误码前缀（BAD_* / NO_*）以及常见业务失败 */
const KNOWN_ERRORS = new Set([
  'BAD_KEY',
  'BAD_ACTION',
  'BAD_SERVICE',
  'BAD_STATUS',
  'BAD_COUNTRY',
  'NO_ACTIVATION',
  'NO_NUMBERS',
  'NO_BALANCE',
  'NO_PRICES',
  'EARLY_CANCEL_DENIED',
  'WRONG_MAX_PRICE',
  'WRONG_SERVICE',
  'WRONG_COUNTRY',
  'BANNED'
]);

function parseError(text) {
  const head = String(text || '').trim().split(/[\s:]/)[0].toUpperCase();
  if (head.startsWith('BAD_') || head.startsWith('NO_') || KNOWN_ERRORS.has(head)) {
    return new SmsError(head, text.trim().slice(0, 200), text);
  }
  return null;
}

export class SmsBower {
  constructor(opts = {}) {
    const cfg = config.sms || {};
    this.apiKey = opts.apiKey || process.env.SMSBOWER_API_KEY || cfg.apiKey || '';
    this.baseUrl = opts.baseUrl || cfg.baseUrl || DEFAULT_BASE;
    this.minAgeMs = opts.minAgeMs ?? cfg.cancelMinAgeMs ?? EARLY_CANCEL_MS;
    this.service = opts.service || cfg.service || 'go'; // Google 的服务代码
    this.country = opts.country ?? cfg.country ?? 0; // 0 = 俄罗斯，按需改
    this.maxPrice = opts.maxPrice ?? cfg.maxPrice ?? null;
    this.minPrice = opts.minPrice ?? cfg.minPrice ?? null;
    this.providerIds = opts.providerIds || cfg.providerIds || '';
    this.exceptProviderIds = opts.exceptProviderIds || cfg.exceptProviderIds || '';
    this.timeoutMs = opts.timeoutMs || cfg.httpTimeoutMs || 20000;
    this.log = opts.log || ((m) => logger.dim(`  [sms] ${m}`));
    /** 取号后未满 2 分钟不能取消，这里排队到窗口结束再退 */
    this.pendingCancel = new Map();
    this.pendingFile = opts.pendingFile || abs('data/sms-pending-cancel.json');
    this.timers = new Set();
    this.loadPending();
  }

  get ready() {
    return Boolean(this.apiKey);
  }

  buildUrl(action, params = {}) {
    const url = new URL(this.baseUrl);
    url.searchParams.set('api_key', this.apiKey);
    url.searchParams.set('action', action);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async call(action, params = {}) {
    if (!this.apiKey) throw new SmsError('NO_KEY', '未配置 SMSBower api_key（config.sms.apiKey 或环境变量 SMSBOWER_API_KEY）');
    const url = this.buildUrl(action, params);
    const shown = url.replace(/api_key=[^&]*/, `api_key=${mask(this.apiKey)}`);
    let res;
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(this.timeoutMs), headers: { accept: '*/*' } });
    } catch (e) {
      throw new SmsError('NETWORK', `请求失败: ${e.message}`);
    }
    const text = (await res.text()).trim();
    if (res.status === 401 || res.status === 403) {
      // 平台的无效 key 直接给 HTTP 401，不返回 BAD_KEY 文本，这里统一归一
      throw new SmsError('BAD_KEY', `api_key 被拒（HTTP ${res.status}）`, text);
    }
    if (!res.ok) throw new SmsError(`HTTP_${res.status}`, `HTTP ${res.status}: ${text.slice(0, 160)}`, text);
    const err = parseError(text);
    if (err) throw err;
    this.log(`${action} → ${text.slice(0, 60)}  (${shown.slice(0, 90)}…)`);
    return text;
  }

  /** 余额（字符串，单位与站点一致） */
  async balance() {
    const t = await this.call('getBalance');
    const m = t.match(/ACCESS_BALANCE:([\d.]+)/);
    if (!m) throw new SmsError('BAD_RESPONSE', `余额响应异常: ${t.slice(0, 120)}`, t);
    return Number(m[1]);
  }

  /**
   * 取号。返回 { id, phone, raw }
   * 号码是纯数字（带国家码，不带 +），例如 79991234567
   */
  async getNumber(opts = {}) {
    const t = await this.call('getNumber', {
      service: opts.service || this.service,
      country: opts.country ?? this.country,
      maxPrice: opts.maxPrice ?? this.maxPrice,
      minPrice: opts.minPrice ?? this.minPrice,
      providerIds: opts.providerIds ?? this.providerIds,
      exceptProviderIds: opts.exceptProviderIds ?? this.exceptProviderIds,
      phoneException: opts.phoneException || ''
    });
    const m = t.match(/ACCESS_NUMBER:(\d+):(\d+)/);
    if (!m) throw new SmsError('BAD_RESPONSE', `取号响应异常: ${t.slice(0, 120)}`, t);
    return { id: m[1], phone: m[2], raw: t, createdAt: Date.now() };
  }

  /** 查码。返回 { state:'wait'|'retry'|'cancel'|'ok', code?, lastCode?, raw } */
  async getStatus(id) {
    const t = await this.call('getStatus', { id });
    if (t.startsWith('STATUS_WAIT_CODE')) return { state: 'wait', raw: t };
    if (t.startsWith('STATUS_WAIT_RETRY')) {
      const lastCode = t.split(':')[1] || '';
      return { state: 'retry', lastCode, raw: t };
    }
    if (t.startsWith('STATUS_CANCEL')) return { state: 'cancel', raw: t };
    const ok = t.match(/STATUS_OK:?\s*(.+)/);
    if (ok) return { state: 'ok', code: ok[1].trim(), raw: t };
    throw new SmsError('BAD_RESPONSE', `查码响应异常: ${t.slice(0, 120)}`, t);
  }

  /** 改状态：1 就绪 / 3 再要一条 / 6 完成 / 8 取消 */
  async setStatus(id, status) {
    const t = await this.call('setStatus', { id, status });
    return { state: t.replace(/^ACCESS_/, '').toLowerCase(), raw: t };
  }

  ready_(id) {
    return this.setStatus(id, 1);
  }
  retry(id) {
    return this.setStatus(id, 3);
  }
  complete(id) {
    return this.setStatus(id, 6);
  }
  /** 取消并退款。2 分钟内可能被拒（EARLY_CANCEL_DENIED） */
  cancel(id) {
    return this.setStatus(id, 8);
  }

  /** 尽力取消：吞掉异常，只记日志，用于失败路径兜底 */
  async safeCancel(id, why = '') {
    if (!id) return false;
    try {
      await this.cancel(id);
      this.log(`已取消激活 ${id}${why ? `（${why}）` : ''}`);
      return true;
    } catch (e) {
      this.log(`取消激活 ${id} 失败: ${e.code || e.message}`);
      return false;
    }
  }

  /* ---------------- 早取消窗口：取号后 2 分钟内取消会被拒且不退款 ---------------- */

  pendingKey(id) {
    return String(id);
  }

  loadPending() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.pendingFile, 'utf8'));
      for (const [id, at] of Object.entries(raw || {})) {
        if (Number.isFinite(at)) this.pendingCancel.set(id, at);
      }
      if (this.pendingCancel.size) {
        this.log(`恢复 ${this.pendingCancel.size} 个待取消激活`);
        this.armTimers();
      }
    } catch {
      /* 没文件就是空的 */
    }
  }

  persistPending() {
    try {
      fs.mkdirSync(path.dirname(this.pendingFile), { recursive: true });
      fs.writeFileSync(this.pendingFile, JSON.stringify(Object.fromEntries(this.pendingCancel), null, 2), 'utf8');
    } catch (e) {
      this.log(`待取消队列落盘失败: ${e.message}`);
    }
  }

  armTimers() {
    for (const [id, dueAt] of this.pendingCancel) {
      const wait = Math.max(0, dueAt - Date.now());
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.flushOne(id).catch(() => {});
      }, wait);
      t.unref?.();
      this.timers.add(t);
    }
  }

  async flushOne(id) {
    try {
      await this.cancel(id);
      this.log(`延时取消成功 ${id}`);
    } catch (e) {
      if (e.code === 'NO_ACTIVATION') this.log(`激活 ${id} 已不存在，出队`);
      else if (e.code === 'EARLY_CANCEL_DENIED') {
        // 还没到窗口，再等 30s
        this.pendingCancel.set(id, Date.now() + 30000);
        this.persistPending();
        this.armTimers();
        return;
      } else this.log(`延时取消失败 ${id}: ${e.code || e.message}`);
    }
    this.pendingCancel.delete(id);
    this.persistPending();
  }

  /**
   * 取消激活，自动尊重「取号后 2 分钟」窗口。
   * 未到窗口时不立即调用（会被拒且不退款），而是排队到窗口结束自动取消。
   * @returns {Promise<{ok?:boolean, deferred?:boolean, waitMs?:number}>}
   */
  async cancelRespectingWindow(id, { createdAt = 0, minAgeMs = EARLY_CANCEL_MS } = {}) {
    if (!id) return { ok: false };
    const age = createdAt ? Date.now() - createdAt : minAgeMs;
    const wait = minAgeMs - age;
    if (wait > 0) {
      const dueAt = Date.now() + wait;
      this.pendingCancel.set(this.pendingKey(id), dueAt);
      this.persistPending();
      this.armTimers();
      this.log(`激活 ${id} 未满 ${Math.round(minAgeMs / 1000)}s，登记延时取消（${Math.round(wait / 1000)}s 后自动退）`);
      return { deferred: true, waitMs: wait };
    }
    try {
      await this.cancel(id);
      return { ok: true };
    } catch (e) {
      if (e.code === 'EARLY_CANCEL_DENIED') {
        this.pendingCancel.set(this.pendingKey(id), Date.now() + 30000);
        this.persistPending();
        this.armTimers();
        return { deferred: true, waitMs: 30000 };
      }
      this.log(`取消激活 ${id} 失败: ${e.code || e.message}`);
      return { ok: false, error: e.code || e.message };
    }
  }

  /** 处理所有到期的待取消（进程重启后手动调一次也行） */
  async flushPendingCancels() {
    const due = [...this.pendingCancel].filter(([, at]) => at <= Date.now());
    for (const [id] of due) await this.flushOne(id);
    return due.length;
  }

  async prices(service = this.service, country = this.country) {
    const t = await this.call('getPrices', { service, country });
    try {
      return JSON.parse(t);
    } catch {
      throw new SmsError('BAD_RESPONSE', `价格响应非 JSON: ${t.slice(0, 120)}`, t);
    }
  }

  async services() {
    const t = await this.call('getServicesList');
    try {
      const j = JSON.parse(t);
      return Array.isArray(j.services) ? j.services : [];
    } catch {
      throw new SmsError('BAD_RESPONSE', `服务列表非 JSON: ${t.slice(0, 120)}`, t);
    }
  }

  /**
   * 轮询等码，直到拿到 / 取消 / 超时。
   * @returns {Promise<{ok:boolean, code?:string, state:string, waitedMs:number, attempts:number, raw?:string}>}
   */
  async waitCode(id, { timeoutMs = 300000, intervalMs = 5000, onTick = null } = {}) {
    const started = Date.now();
    let attempts = 0;
    let lastRetryCode = '';
    while (Date.now() - started < timeoutMs) {
      attempts++;
      let st;
      try {
        st = await this.getStatus(id);
      } catch (e) {
        if (e.code === 'NO_ACTIVATION') {
          return { ok: false, state: 'gone', waitedMs: Date.now() - started, attempts };
        }
        this.log(`查码失败(${attempts}): ${e.code || e.message}，继续等`);
        await sleep(intervalMs);
        continue;
      }
      if (onTick) onTick(st, attempts);
      if (st.state === 'ok') {
        return { ok: true, code: st.code, state: 'ok', waitedMs: Date.now() - started, attempts };
      }
      if (st.state === 'cancel') {
        return { ok: false, state: 'cancel', waitedMs: Date.now() - started, attempts };
      }
      if (st.state === 'retry' && st.lastCode && st.lastCode !== lastRetryCode) {
        lastRetryCode = st.lastCode;
        this.log(`服务端提示重发，上一码: ${st.lastCode}`);
      }
      await sleep(intervalMs);
    }
    return { ok: false, state: 'timeout', waitedMs: Date.now() - started, attempts };
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let cached = null;
export function smsBower() {
  if (!cached) cached = new SmsBower();
  return cached;
}

export function resetSmsBower() {
  cached = null;
}

export default { SmsBower, SmsError, smsBower, resetSmsBower };
