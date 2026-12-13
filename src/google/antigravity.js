/* ------------------------------------------------------------------ *
 * Antigravity（反重力）接入：OAuth 授权拿 RT + 封禁探针。
 *
 * 参数与报文均对齐官方客户端 / 社区实证（CPA CLIProxyAPI + Antigravity-Manager）：
 *  - OAuth：官方 installed-app 客户端（公开 client_id/secret），
 *    redirect_uri=http://localhost:51121/oauth-callback（code 从跳转 URL 里截，不需要监听端口）
 *  - 封禁判据：只有数据面推理端点 v1internal:generateContent 会在鉴权层返回
 *    403 PERMISSION_DENIED + TOS 文案；控制面端点（fetchAvailableModels 等）
 *    对封禁号仍回 200，不能作判据；gemini 网页版同理不可靠
 *  - 探针报文：完整 Antigravity 信封（project/model/userAgent/requestId/request），
 *    UA 用官方 hub UA，避免残缺报文被 WAF 误判成异常流量
 * ------------------------------------------------------------------ */

import crypto from 'node:crypto';
import tls from 'node:tls';
import { config } from '../config.js';
import { parseProxy, chainTunnel } from '../proxy.js';
import { effectiveProxyOf } from '../store.js';

/* ---------------- OAuth 常量（官方 Antigravity 客户端，公开值） ---------------- */
export const AGY_CLIENT_ID = ['1071006060591', 'tmhssin2h21lcre235vtolojh4g403ep'].join('-') + '.apps.googleusercontent.com';
const AGY_CLIENT_SECRET = 'GOCSPX-' + ['K58FWR486LdL', 'J1mLB8sXC4z6qDAf'].join('');
const AGY_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const AGY_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const AGY_REDIRECT_URI = 'http://localhost:51121/oauth-callback';
const AGY_SCOPES = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
  'https://www.googleapis.com/auth/aicode',
  'https://www.googleapis.com/auth/cclog',
  'https://www.googleapis.com/auth/experimentsandconfigs'
].join(' ');

/* ---------------- 探针常量 ---------------- */
// Daily 主力 + Prod 兜底（社区实证：Prod 已从推理端点移除但仍能识别 403）
const BAN_PROBE_ENDPOINTS = [
  'https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent',
  'https://cloudcode-pa.googleapis.com/v1internal:generateContent'
];
const REQUEST_PROBE_ENDPOINTS = BAN_PROBE_ENDPOINTS;
// 解锁检测：控制面端点（封禁号也回 200，可独立于封禁态查 onboarding）
const UNLOCK_BASE = 'https://daily-cloudcode-pa.googleapis.com/v1internal:';
const PROBE_MODEL = 'gemini-4h';
// 官方 Antigravity Hub UA（2.36.0 / CL 1031268331，与 CPA 默认出口一致）
const AGY_UA = 'antigravity/hub/2.36.0 (aidev_client; os_type=darwin; arch=arm64; cl=1031268331)';
const X_GOOG_API_CLIENT = 'gl-go/1.25.3';

/** 授权 URL：state 由调用方保存用于回调校验 */
export function buildAuthUrl(state, { authuser, loginHint, hl = 'en' } = {}) {
  const q = new URLSearchParams({
    access_type: 'offline',
    client_id: AGY_CLIENT_ID,
    prompt: 'consent',
    redirect_uri: AGY_REDIRECT_URI,
    response_type: 'code',
    scope: AGY_SCOPES,
    state
  });
  if (hl) q.set('hl', String(hl));
  /* login_hint 直指目标邮箱：避免多签容器强制先跳 /v3/signin/accountchooser 选号页白耗十余秒 */
  if (loginHint) q.set('login_hint', String(loginHint).trim());
  /* 多签容器靶向：子号授权必须打到本号槽位，否则默认落 u/0——
     RT 静默串号比失败更糟。query 参数被忽略时由 userinfo 反查兜底（agauth.js） */
  if (Number.isSafeInteger(authuser)) q.set('authuser', String(authuser));
  return `${AGY_AUTH_URL}?${q.toString()}`;
}

/**
 * 判断 latin1 缓冲区的 HTTP/1.1 响应体是否已完整到达：
 * - Content-Length: N → body 字节数 >= N 即完整；
 * - Transfer-Encoding: chunked → 逐块走完并收到末块 0\r\n\r\n 即完整；
 * 收齐后立即结算，不必苦等代理链路半关连接（SOCKS5 隧道常拖延数秒才发 FIN）。
 */
export function isHttpResponseComplete(buf) {
  const idx = buf.indexOf('\r\n\r\n');
  if (idx === -1) return false;
  const head = buf.slice(0, idx);
  const body = buf.slice(idx + 4);
  if (/transfer-encoding:\s*chunked/i.test(head)) {
    let pos = 0;
    while (pos < body.length) {
      const eol = body.indexOf('\r\n', pos);
      if (eol === -1) return false;
      const size = parseInt(body.slice(pos, eol).trim().split(';')[0], 16);
      if (Number.isNaN(size)) return false;
      if (size === 0) return body.length >= eol + 4;
      const next = eol + 2 + size + 2;
      if (body.length < next) return false;
      pos = next;
    }
    return false;
  }
  const cl = head.match(/content-length:\s*(\d+)/i);
  if (cl) return body.length >= Number(cl[1]);
  return false;
}

/* ---------------- 链式 HTTPS POST（复用 proxy.js 隧道，POST 版） ---------------- */
function rawHttpPost(stream, host, path, headers, bodyStr, { readTimeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return reject(new Error('响应不完整：连响应头都没收全'));
      resolve({ head: buf.slice(0, idx), body: buf.slice(idx + 4) });
    };
    const timer = setTimeout(() => finish(), readTimeoutMs);
    stream.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      if (isHttpResponseComplete(buf)) {
        clearTimeout(timer);
        finish();
        try { stream.destroy(); } catch { /* ignore */ }
      }
    });
    stream.once('end', () => {
      clearTimeout(timer);
      finish();
    });
    stream.once('close', () => {
      clearTimeout(timer);
      finish();
    });
    stream.once('error', (e) => {
      clearTimeout(timer);
      done = true;
      reject(new Error(`读取失败: ${e.message}`));
    });
    const head =
      `POST ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n` +
      Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join('') +
      `Content-Length: ${Buffer.byteLength(bodyStr)}\r\n\r\n`;
    stream.write(head + bodyStr);
  });
}

function statusOf(head) {
  const m = head.match(/^HTTP\/[\d.]+ (\d{3})/);
  return m ? Number(m[1]) : 0;
}

/** 正经 chunked 解码：size 行 + 定长数据交替，0-size 收尾。body 不完整也能解出已到的部分 */
function decodeChunked(body) {
  let out = '';
  let pos = 0;
  while (pos < body.length) {
    const eol = body.indexOf('\r\n', pos);
    if (eol === -1) break;
    const size = parseInt(body.slice(pos, eol).trim(), 16);
    if (Number.isNaN(size)) return null; // 不是 chunked
    if (size === 0) return out;
    out += body.slice(eol + 2, eol + 2 + size);
    pos = eol + 2 + size + 2;
  }
  return out;
}

function bodyJson(head, body) {
  let raw = body;
  if (/transfer-encoding:\s*chunked/i.test(head)) {
    const decoded = decodeChunked(body);
    if (decoded != null) raw = decoded;
  } else {
    const m = head.match(/content-length:\s*(\d+)/i);
    if (m) raw = body.slice(0, Number(m[1]));
  }
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 无账号级 exit 时用一级 upstream 作单跳出口；两者都没有就明确报错，
 * 不把 null 送进 chainTunnel 让它炸成难懂的 host 读取异常。 */
function tunnelPlan(proxies) {
  if (proxies?.exit) return { exit: proxies.exit, upstream: proxies.upstream || null };
  if (proxies?.upstream) return { exit: proxies.upstream, upstream: null };
  throw new Error('未配置可用代理出口');
}

/** 链式隧道发 JSON POST。proxies = {exit, upstream}（exit=账号二级代理，upstream=一级出口） */
async function tunneledPost(host, path, headers, payload, proxies, timeoutMs = 15000) {
  let sock = null;
  try {
    const plan = tunnelPlan(proxies);
    sock = await chainTunnel(plan.exit, plan.upstream, host, 443, timeoutMs);
    const stream = await new Promise((resolve, reject) => {
      const t = tls.connect({ socket: sock, servername: host }, () => resolve(t));
      t.once('error', (e) => reject(new Error(`TLS 失败: ${e.message}`)));
      setTimeout(() => reject(new Error('TLS 握手超时')), timeoutMs);
    });
    const bodyStr = typeof payload === 'string' ? payload : JSON.stringify(payload);
    const { head, body } = await rawHttpPost(stream, host, path, headers, bodyStr, { readTimeoutMs: timeoutMs });
    const json = bodyJson(head, body);
    // 分类器/错误摘要吃解码后的文本；json 解不出来时至少 raw body 可见
    const text = json ? JSON.stringify(json) : /transfer-encoding:\s*chunked/i.test(head) ? decodeChunked(body) || body : body;
    return { status: statusOf(head), head, body, text, json };
  } finally {
    try {
      if (sock) sock.destroy();
    } catch {
      /* ignore */
    }
  }
}

export async function tunneledGet(host, path, headers, proxies, timeoutMs = 15000) {
  let sock = null;
  try {
    const plan = tunnelPlan(proxies);
    sock = await chainTunnel(plan.exit, plan.upstream, host, 443, timeoutMs);
    const stream = await new Promise((resolve, reject) => {
      const t = tls.connect({ socket: sock, servername: host }, () => resolve(t));
      t.once('error', (e) => reject(new Error(`TLS 失败: ${e.message}`)));
      setTimeout(() => reject(new Error('TLS 握手超时')), timeoutMs);
    });
    const result = await new Promise((resolve, reject) => {
      let buf = '';
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        const idx = buf.indexOf('\r\n\r\n');
        if (idx === -1) return reject(new Error('响应不完整'));
        resolve({ head: buf.slice(0, idx), body: buf.slice(idx + 4) });
      };
      const timer = setTimeout(finish, timeoutMs);
      stream.on('data', (chunk) => {
        buf += chunk.toString('latin1');
        if (isHttpResponseComplete(buf)) {
          clearTimeout(timer);
          finish();
          try { stream.destroy(); } catch { /* ignore */ }
        }
      });
      stream.once('end', () => { clearTimeout(timer); finish(); });
      stream.once('close', () => { clearTimeout(timer); finish(); });
      stream.once('error', (e) => { clearTimeout(timer); done = true; reject(new Error(`读取失败: ${e.message}`)); });
      const head =
        `GET ${path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n` +
        Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n';
      stream.write(head);
    });
    const json = bodyJson(result.head, result.body);
    return { status: statusOf(result.head), json, text: result.body.slice(0, 300) };
  } finally {
    try { if (sock) sock.destroy(); } catch { /* ignore */ }
  }
}

/** 反查 access_token 归属邮箱——容器多签授权的串号兜底：
 * authuser 参数一旦被 Google 忽略，同意流会静默落到默认号；
 * 存 RT 前必须用它调 userinfo 验明正身，邮箱不符=拒存。 */
export async function verifyTokenEmail(accessToken, account, { timeoutMs = 12000 } = {}) {
  const t0 = Date.now();
  const r = await tunneledGet(
    'www.googleapis.com',
    '/oauth2/v2/userinfo',
    { Authorization: `Bearer ${accessToken}`, 'User-Agent': AGY_UA },
    proxiesFor(account),
    timeoutMs
  ).catch((e) => ({ status: 0, error: String(e.message || e).slice(0, 80) }));
  const email = r.json?.email ? String(r.json.email).toLowerCase() : null;
  return { ok: Boolean(email), status: r.status, email, error: r.error || null, ms: Date.now() - t0 };
}

/** 账号的链式代理上下文：exit=实际账号出口（个人代理/池容器代理/旧母号代理），upstream=全局一级出口 */
export function proxiesFor(account) {
  const upstream = config.proxy?.upstream ? parseProxy(config.proxy.upstream) : null;
  const rawExit = effectiveProxyOf(account);
  const exit = rawExit ? parseProxy(rawExit) : null;
  return { exit, upstream };
}

/* ---------------- token 交换与刷新 ---------------- */
export async function exchangeCode(code, account, { timeoutMs = 15000 } = {}) {
  const t0 = Date.now();
  const form = new URLSearchParams({
    code,
    client_id: AGY_CLIENT_ID,
    client_secret: AGY_CLIENT_SECRET,
    redirect_uri: AGY_REDIRECT_URI,
    grant_type: 'authorization_code'
  }).toString();
  const u = new URL(AGY_TOKEN_URL);
  const r = await tunneledPost(
    u.hostname,
    u.pathname,
    { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': AGY_UA },
    form,
    proxiesFor(account),
    timeoutMs
  );
  const ms = Date.now() - t0;
  if (r.status !== 200 || !r.json?.access_token) {
    return { ok: false, status: r.status, ms, detail: `token 交换失败 HTTP ${r.status}: ${(r.text || r.body || '').slice(0, 160)}` };
  }
  return {
    ok: true,
    status: r.status,
    ms,
    accessToken: r.json.access_token,
    refreshToken: r.json.refresh_token || '',
    expiresIn: r.json.expires_in || 3600
  };
}

/** refresh 响应里的「RT 已被吊销」信号——invalid_grant / unauthorized_client / revoked。
 *  出现即代表 OAuth 授权整体失效（掉授权），不是瞬时网络错：调用方应给账号打
 *  agy.state='unauthorized' 标记，需重跑授权才能恢复。 */
export function isRtRevokedError(text) {
  return /invalid_grant|unauthorized_client|token has been (expired|revoked)|revoked/i.test(String(text || ''));
}

export async function refreshAccessToken(refreshToken, account, { timeoutMs = 15000 } = {}) {
  const form = new URLSearchParams({
    client_id: AGY_CLIENT_ID,
    client_secret: AGY_CLIENT_SECRET,
    refresh_token: refreshToken,
    grant_type: 'refresh_token'
  }).toString();
  const u = new URL(AGY_TOKEN_URL);
  const r = await tunneledPost(
    u.hostname,
    u.pathname,
    { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': AGY_UA },
    form,
    proxiesFor(account),
    timeoutMs
  );
  if (r.status !== 200 || !r.json?.access_token) {
    const detail = `refresh 失败 HTTP ${r.status}: ${(r.text || r.body || '').slice(0, 500)}`;
    return { ok: false, status: r.status, detail, rtRevoked: isRtRevokedError(r.text || r.body || '') };
  }
  return { ok: true, status: r.status, accessToken: r.json.access_token, expiresIn: r.json.expires_in || 3600 };
}

/* ---------------- 封禁探针 ---------------- */
function buildProbePayload() {
  const sessionId = crypto.randomUUID();
  const conversation = crypto.createHash('sha256').update(sessionId).digest('hex').slice(0, 16);
  const trajectory = crypto.randomUUID().replace(/-/g, '').slice(0, 8);
  return {
    project: '',
    model: PROBE_MODEL,
    userAgent: AGY_UA,
    requestId: `agent/${conversation}/${Date.now()}/${trajectory}/1`,
    request: {
      contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
      systemInstruction: { role: 'user', parts: [{ text: 'You are Antigravity, a helpful assistant.' }] },
      generationConfig: {
        maxOutputTokens: 32000,
        thinkingConfig: { includeThoughts: true, thinkingLevel: 'LOW' }
      },
      session_id: sessionId
    }
  };
}

/** 响应归类：2xx+candidates=clean / 403+TOS证据=banned / 其余 unknown（宁 unknown 不误判） */
export function classifyProbeResponse(status, body) {
  if (status >= 200 && status < 300) {
    return body.includes('"candidates"') ? 'clean' : 'unknown';
  }
  // 429 限流/配额耗尽 = 请求过了鉴权到达数据面——链路本身是通的，非封禁/未验证
  if (status === 429) return 'clean';
  if (status !== 403) return 'unknown';
  const t = String(body || '').toLowerCase();
  // 验证挑战不是封禁（待用户补验证）
  if (t.includes('validation_required') || t.includes('validation_url') || t.includes('verify your account') || t.includes('further action is required')) {
    return 'unknown';
  }
  // 高置信 TOS 封禁证据
  if (t.includes('violation of terms of service') || t.includes('tos_violation') || t.includes('has been disabled in this account') || t.includes('submit an appeal')) {
    return 'banned';
  }
  return 'unknown';
}

/** 封禁探测主入口：refresh → access → 最小推理请求。
 *  返回 {state:'clean'|'banned'|'unknown', detail, checkedAt} */
export async function probeAntigravityBan(account, { timeoutMs = 18000 } = {}) {
  const rt = account?.agy?.refreshToken;
  if (!rt) return { state: 'unknown', detail: '未授权：先跑 agauth 拿 refresh token', checkedAt: Date.now() };

  const tok = await refreshAccessToken(rt, account, { timeoutMs });
  if (!tok.ok) return { state: 'unknown', detail: `刷新 access token 失败: ${tok.detail}`, checkedAt: Date.now() };

  const payload = buildProbePayload();
  const headers = {
    Authorization: `Bearer ${tok.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': AGY_UA,
    'X-Goog-Api-Client': X_GOOG_API_CLIENT
  };
  let lastDetail = '';
  for (const ep of BAN_PROBE_ENDPOINTS) {
    const u = new URL(ep);
    try {
      const r = await tunneledPost(u.hostname, u.pathname, headers, payload, proxiesFor(account), timeoutMs);
      const state = classifyProbeResponse(r.status, r.text || r.body || '');
      if (state === 'clean') {
        return { state: 'clean', detail: `推理端点 ${r.status === 429 ? '429 配额耗尽' : '2xx'}（${u.hostname}），未被 TOS 封禁`, checkedAt: Date.now() };
      }
      if (state === 'banned') {
        const snippet = (r.json?.error?.message || r.text || r.body || '').slice(0, 140);
        return { state: 'banned', detail: `403 TOS 封禁: ${snippet}`, checkedAt: Date.now() };
      }
      lastDetail = `HTTP ${r.status}（证据不足）`;
    } catch (e) {
      lastDetail = String(e.message || e).slice(0, 100);
    }
  }
  return { state: 'unknown', detail: `两个端点都无结论: ${lastDetail}`, checkedAt: Date.now() };
}

/* ---------------- 请求连通探测（授权账号专属） ---------------- */
function apiErrorMessage(json, text) {
  const raw = json?.error?.message || json?.error?.status || json?.message || text || '';
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 500);
}

/** refresh → access → 最小推理请求；ok=请求真正打通，state 保留 clean/banned/unknown 分类。
 *  返回 {ok,state,stage,status,ms,error,detail,attempts,checkedAt}；attempts 保留逐步证据。 */
export async function probeAntigravityRequest(account, { timeoutMs = 18000, project = '', accessToken = '', refresh = refreshAccessToken, post = tunneledPost } = {}) {
  const checkedAt = Date.now();
  const rt = account?.agy?.refreshToken;
  if (!rt && !accessToken) {
    return {
      ok: false,
      stage: 'auth',
      status: 0,
      ms: 0,
      error: '未授权：先跑 agauth 拿 refresh token',
      detail: '未授权：先跑 agauth 拿 refresh token',
      attempts: [],
      checkedAt
    };
  }

  const t0 = Date.now();
  const attempts = [];
  const tRefresh = Date.now();
  let tok;
  try {
    tok = accessToken ? { ok: true, accessToken } : await refresh(rt, account, { timeoutMs });
  } catch (e) {
    const error = String(e.message || e).slice(0, 240);
    attempts.push({ step: 'refresh', status: 0, ms: Date.now() - tRefresh, ok: false, error });
    return {
      ok: false,
      stage: 'refresh',
      status: 0,
      ms: Date.now() - t0,
      error,
      detail: `refresh 连接异常: ${error}`,
      attempts,
      checkedAt
    };
  }
  attempts.push({
    step: 'refresh',
    status: tok?.status || (tok?.ok ? 200 : 0),
    ms: Date.now() - tRefresh,
    ok: Boolean(tok?.ok),
    error: tok?.ok ? '' : String(tok?.detail || 'refresh 失败').slice(0, 240)
  });
  if (!tok?.ok) {
    const error = attempts[0].error || 'refresh 失败';
    return {
      ok: false,
      stage: 'refresh',
      status: attempts[0].status || 0,
      ms: Date.now() - t0,
      error,
      detail: `refresh 失败: ${error}`,
      attempts,
      checkedAt
    };
  }

  const headers = {
    Authorization: `Bearer ${tok.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': AGY_UA,
    'X-Goog-Api-Client': X_GOOG_API_CLIENT
  };
  const payload = buildProbePayload();
  if (project) payload.project = String(project);
  for (const ep of REQUEST_PROBE_ENDPOINTS) {
    const u = new URL(ep);
    const started = Date.now();
    let rec;
    try {
      const r = await post(u.hostname, u.pathname, headers, payload, proxiesFor(account), timeoutMs);
      const body = r.text || r.body || '';
      const classification = classifyProbeResponse(r.status, body);
      const ok = classification === 'clean';
      const error = ok
        ? ''
        : `HTTP ${r.status}${apiErrorMessage(r.json, body) ? `: ${apiErrorMessage(r.json, body)}` : ''}`;
      rec = { step: 'generateContent', endpoint: u.hostname, status: r.status, ms: Date.now() - started, ok, classification, error };
    } catch (e) {
      rec = { step: 'generateContent', endpoint: u.hostname, status: 0, ms: Date.now() - started, ok: false, classification: 'unknown', error: String(e.message || e).slice(0, 240) };
    }
    attempts.push(rec);
    if (rec.ok) {
      return {
        ok: true,
        state: 'clean',
        stage: 'generateContent',
        status: rec.status,
        ms: Date.now() - t0,
        error: '',
        detail: `请求成功（${rec.endpoint} HTTP ${rec.status}${rec.status === 429 ? ' 配额耗尽' : ''} · ${rec.ms}ms）`,
        attempts,
        checkedAt
      };
    }
  }
  const last = attempts[attempts.length - 1] || {};
  const state = attempts.some((x) => x.classification === 'banned') ? 'banned' : 'unknown';
  return {
    ok: false,
    state,
    stage: 'generateContent',
    status: last.status || 0,
    ms: Date.now() - t0,
    error: last.error || '未知错误',
    detail: `请求失败: ${last.error || '未知错误'}`,
    attempts,
    checkedAt
  };
}

/* ---------------- 解锁（onboarding）状态检测 ---------------- */
/** loadCodeAssist 返回归类：
 *  unlocked   = currentTier 非空或已绑 cloudaicompanionProject（完成过 onboardUser）
 *  eligible   = 未解锁但 allowedTiers 非空（跑一遍 onboardUser 就能解锁）
 *  ineligible = 全部 tier 都在 ineligibleTiers（地区/年龄/账号类型不合规，解锁不了）
 *  unknown    = 请求失败或响应不认得（宁 unknown 不误判）
 */
export function classifyUnlock(load) {
  const tier = load?.currentTier?.id || load?.currentTier?.name || '';
  const project = load?.cloudaicompanionProject || '';
  if (tier || project) {
    return { state: 'unlocked', tier: tier || load?.paidTier?.id || '', project };
  }
  const allowed = Array.isArray(load?.allowedTiers) ? load.allowedTiers : [];
  const ineligible = Array.isArray(load?.ineligibleTiers) ? load.ineligibleTiers : [];
  if (allowed.length) return { state: 'eligible', tier: '', project: '', allowed: allowed.map((t) => t.id || t).filter(Boolean), ineligible };
  if (ineligible.length) return { state: 'ineligible', tier: '', project: '', ineligible };
  return { state: 'unknown', tier: '', project: '' };
}

function ineligibleReasons(list) {
  return (list || [])
    .map((t) => {
      const code = t.reasonCode || t.reason_code || '';
      const msg = t.reasonMessage || t.reason_message || t.userMessage || '';
      const name = t.tierId || t.tier_id || '';
      return [name, code, msg].filter(Boolean).join(': ');
    })
    .filter(Boolean)
    .join('; ');
}

/**
 * 反重力额度探针：refresh → retrieveUserQuotaSummary（IDE 同款分组额度：
 * 每模型组 5h + 周双窗口，remainingFraction 剩余比例）+ retrieveUserQuota（按模型细分）。
 * 关键：必须打 daily- 主机——普通 cloudcode-pa 主机恒回 remainingFraction=1 的假满额
 * （社区逆向实证：2026-11 起只有 daily- 报真实用量）。
 * 返回 {ok, groups:[{name,buckets:[{id,window,remaining,resetTime,resetInMs,description}]}],
 *        models:[{modelId,tokenType,remaining,resetTime}], detail, checkedAt}
 */
export async function probeAntigravityQuota(account, { timeoutMs = 15000, accessToken = '', project = '' } = {}) {
  let tok = accessToken ? { ok: true, accessToken } : null;
  if (!tok) {
    const rt = account?.agy?.refreshToken;
    if (!rt) return { ok: false, detail: '未授权：先跑 agauth 拿 refresh token', checkedAt: Date.now() };
    tok = await refreshAccessToken(rt, account, { timeoutMs });
    if (!tok.ok) return { ok: false, detail: `刷新 access token 失败: ${tok.detail}`, checkedAt: Date.now() };
  }
  const headers = {
    Authorization: `Bearer ${tok.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': AGY_UA,
    'X-Goog-Api-Client': X_GOOG_API_CLIENT
  };
  const proj = String(project || account?.agy?.unlock?.project || '');
  const payload = proj ? { project: proj } : {};
  const call = (method) => {
    const u = new URL(`${UNLOCK_BASE}${method}`);
    return tunneledPost(u.hostname, u.pathname, headers, payload, proxiesFor(account), timeoutMs);
  };

  const pct = (f) => (typeof f === 'number' ? Math.round(f * 1000) / 10 : null);
  /* 两个额度端点互不依赖——并发打两条隧道，比串行省一跳 RTT（2026-12-14 慢探测实证优化） */
  const [sumR, modR] = await Promise.all([
    call('retrieveUserQuotaSummary').then((r) => ({ ok: true, r })).catch((e) => ({ ok: false, err: String(e.message || e).slice(0, 160) })),
    call('retrieveUserQuota').then((r) => ({ ok: true, r })).catch(() => ({ ok: false }))
  ]);
  /* retrieveUserQuotaSummary：groups[].buckets[] = 分窗口额度表 */
  let groups = [];
  let sumErr = '';
  if (sumR.ok) {
    const r = sumR.r;
    const resp = r.json?.response || r.json || {};
    const gs = Array.isArray(resp.groups) ? resp.groups : [];
    groups = gs.map((g) => ({
      name: g.displayName || g.display_name || g.name || '',
      buckets: (Array.isArray(g.buckets) ? g.buckets : []).map((b) => {
        const remaining = typeof b.remainingFraction === 'number' ? b.remainingFraction : null;
        const resetMs = b.resetTime ? Date.parse(b.resetTime) : null;
        return {
          id: b.bucketId || b.bucket_id || '',
          name: b.displayName || '',
          window: b.window || '',
          remaining,
          remainingPct: pct(remaining),
          resetTime: b.resetTime || '',
          resetInMs: Number.isFinite(resetMs) ? Math.max(0, resetMs - Date.now()) : null,
          description: b.description || '',
          disabled: Boolean(b.disabled)
        };
      })
    })).filter((g) => g.buckets.length || g.name);
    if (!groups.length && !r.json) sumErr = `HTTP ${r.status}: ${apiErrorMessage(r.json, r.text || '') || (r.text || '').slice(0, 120)}`;
    else if (!groups.length) sumErr = '响应无 groups 字段';
  } else {
    sumErr = sumR.err || '请求失败';
  }
  /* retrieveUserQuota：按模型细分（tokenType=REQUESTS 的请求配额）；拿不到不阻塞汇总 */
  let models = [];
  if (modR.ok) {
    const resp = modR.r.json?.response || modR.r.json || {};
    const bs = Array.isArray(resp.buckets) ? resp.buckets : [];
    models = bs.map((b) => {
      const remaining = typeof b.remainingFraction === 'number' ? b.remainingFraction : null;
      return { modelId: b.modelId || b.model_id || '', tokenType: b.tokenType || b.token_type || '', remaining, remainingPct: pct(remaining), resetTime: b.resetTime || '' };
    }).filter((m) => m.modelId);
  }

  if (!groups.length && !models.length) {
    return { ok: false, detail: `额度查询失败: ${sumErr || '两个端点均无数据'}`, checkedAt: Date.now() };
  }
  /* 概览行：每组拼「5h xx% · 周 xx%」 */
  const winName = (w) => (/week/i.test(w) ? '周' : /day|24/i.test(w) ? '日' : w || '?');
  const parts = groups.map((g) => {
    const bs = g.buckets
      .filter((b) => b.remainingPct != null)
      .map((b) => `${winName(b.window)} ${b.remainingPct}%`)
      .join(' · ');
    return bs ? `${g.name || '额度'} ${bs}` : '';
  }).filter(Boolean);
  const modelMin = models.length ? Math.min(...models.map((m) => (m.remainingPct ?? 100))) : null;
  const detail = parts.join(' | ') + (modelMin != null ? ` | 模型最低 ${modelMin}%` : '');
  return { ok: true, groups, models, detail: detail || '额度响应已收（无窗口数据）', checkedAt: Date.now() };
}

/**
 * 解锁状态探针：refresh → loadCodeAssist(+fetchUserInfo 取 regionCode)。
 * 注意必须带 token——没有 cookie 态可查该状态（控制面 API 只认 OAuth Bearer）。
 * 返回 {state:'unlocked'|'eligible'|'ineligible'|'unknown', tier, project, region, detail, checkedAt}
 */
export async function probeAntigravityUnlock(account, { timeoutMs = 15000, accessToken = '' } = {}) {
  let tok = accessToken ? { ok: true, accessToken } : null;
  if (!tok) {
    const rt = account?.agy?.refreshToken;
    if (!rt) return { state: 'unknown', detail: '未授权：先跑 agauth 拿 refresh token', checkedAt: Date.now() };
    tok = await refreshAccessToken(rt, account, { timeoutMs });
    if (!tok.ok) return { state: 'unknown', detail: `刷新 access token 失败: ${tok.detail}`, checkedAt: Date.now() };
  }
  const headers = {
    Authorization: `Bearer ${tok.accessToken}`,
    'Content-Type': 'application/json',
    'User-Agent': AGY_UA,
    'X-Goog-Api-Client': X_GOOG_API_CLIENT
  };
  const u = new URL(`${UNLOCK_BASE}loadCodeAssist`);
  let r;
  try {
    r = await tunneledPost(
      u.hostname,
      u.pathname,
      headers,
      { metadata: { ideType: 'ANTIGRAVITY', ideName: 'antigravity', ideVersion: '2.36.0', pluginType: 'GEMINI' } },
      proxiesFor(account),
      timeoutMs
    );
  } catch (e) {
    return { state: 'unknown', detail: `loadCodeAssist 失败: ${String(e.message || e).slice(0, 100)}`, checkedAt: Date.now() };
  }
  if (!r.json) {
    return { state: 'unknown', detail: `loadCodeAssist HTTP ${r.status}: ${(r.text || '').slice(0, 120)}`, checkedAt: Date.now() };
  }
  const c = classifyUnlock(r.json);
  // regionCode 是 eligibility 判据的一部分（UNSUPPORTED_LOCATION）——顺手取回辅助诊断
  let region = '';
  try {
    const fu = new URL(`${UNLOCK_BASE}fetchUserInfo`);
    const fr = await tunneledPost(fu.hostname, fu.pathname, headers, {}, proxiesFor(account), timeoutMs);
    region = fr.json?.regionCode || fr.json?.region_code || '';
  } catch {
    /* 区域拿不到不阻塞主结论 */
  }
  let detail;
  if (c.state === 'unlocked') {
    detail = `已解锁（tier=${c.tier || '?'}${c.project ? `, project=${c.project}` : ''}）`;
  } else if (c.state === 'eligible') {
    const inel = ineligibleReasons(c.ineligible);
    detail = `未解锁，可选 tier: ${(c.allowed || []).join(', ') || '?'}${inel ? `（不可选: ${inel}）` : ''}`;
  } else if (c.state === 'ineligible') {
    detail = `不可解锁: ${ineligibleReasons(c.ineligible) || 'ineligibleTiers 无明细'}`;
  } else {
    detail = 'loadCodeAssist 响应无 tier 字段（状态未知）';
  }
  if (region) detail += ` [region=${region}]`;
  return { state: c.state, tier: c.tier, project: c.project, region, detail, checkedAt: Date.now() };
}
