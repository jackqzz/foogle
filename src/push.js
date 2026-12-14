/* ------------------------------------------------------------------ *
 * 账号推送（2026-12-14）：把凭证经 API 推到外部号池。
 *
 * 目标 = config.push.targets.<id>，按 type 分派请求契约；
 * format = 凭证格式（'antigravity' = agy.refreshToken 授权体）。
 *
 * 第一目标 matrixrouter（契约实证见 MatrixRouter-handoff/api-notes.md）：
 *   POST {base}/admin/oauth/antigravity/import   header: x-admin-token
 *   body {refresh_token, label, proxy?, auto_provision:{group}}
 *   GET  {base}/admin/oauth-accounts → 已入库名单（label/email 去重判据）
 * 交接纪律沿用：
 *   - 先拉名单再去重；拉单失败 ≠ 空名单——整批中止，不当成零账号推
 *   - HTTP503/网关 HTML = 服务端没活服务——停剩余推送，不归因到账号
 *   - duplicate/409 不算失败——已存在就跳过不重建
 *   - 日志不落 refresh_token / token 原文
 * ------------------------------------------------------------------ */

import { createHash } from 'node:crypto';
import { config } from './config.js';
import { logger } from './util/log.js';
import { effectiveProxyOf, patchAccount, getAccount, listProxies } from './store.js';
import { parseProxy } from './proxy.js';

const PUSH_TIMEOUT_MS = 20000;

/** 规范化推送目标列表（token/password 不外发——只透 tokenSet 布尔） */
export function pushTargets() {
  const t = config.push?.targets || {};
  return Object.entries(t).map(([id, x]) => ({
    id,
    name: x?.name || id,
    type: x?.type || id,
    baseUrl: String(x?.baseUrl || '').replace(/\/+$/, ''),
    group: x?.group || '',
    format: x?.format || 'antigravity',
    enabled: x?.enabled !== false,
    tokenSet: Boolean(x?.token || (x?.username && x?.password))
  }));
}

function targetOf(id) {
  const x = config.push?.targets?.[id];
  if (!x) return null;
  return {
    id, name: x.name || id, type: x.type || id,
    baseUrl: String(x.baseUrl || '').replace(/\/+$/, ''),
    token: String(x.token || ''), group: x.group || '',
    username: String(x.username || ''), password: String(x.password || ''),
    template: String(x.template || ''), batch: String(x.batch || ''),
    format: x.format || 'antigravity', enabled: x.enabled !== false
  };
}

/** 统一 fetch：JSON 进 JSON 出，超时 AbortError，非 JSON 响应保留状态码+片段。
   token → x-admin-token（matrixrouter）；bearer → Authorization Bearer（agyopen 开放API）。 */
async function pushFetch(url, { method = 'GET', token = '', bearer = '', body = null, timeoutMs = PUSH_TIMEOUT_MS } = {}) {
  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), timeoutMs);
  const started = Date.now();
  try {
    const r = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { 'x-admin-token': token } : {}),
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctl.signal
    });
    const ms = Date.now() - started;
    const text = await r.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    /* Cloudflare 人机验证（Just a moment 挑战页）——不是 API 应答：
       数据中心 IP/TLS 指纹被防爬拦下，重试无用，需要目标侧放行或住宅代理出口 */
    const cfBlocked = data === null && /just a moment|challenge-platform|cf-mitigated|enable javascript and cookies/i.test(text);
    return { status: r.status, ms, data, raw: text.slice(0, 300), isJson: data !== null, cfBlocked };
  } finally {
    clearTimeout(tm);
  }
}

const CF_MSG = 'Cloudflare 人机验证拦截（目标站防爬：数据中心 IP/TLS 被拦——需目标侧放行或走住宅代理出口）';

/* MatrixRouter：账号列表原文兼容数组/{data:{data:[…]}}/{data:[…]} 三种包装，
   形状认不出来就抛错——误判空名单会造成重复推送（交接纪律）。 */
function mrAccountRows(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.data?.data)) return data.data.data;
  throw new Error('账号列表响应结构不认识');
}

const mrEmailOf = (row) => String(row?.email || row?.label || row?.name || '').trim().toLowerCase();

/* ------------------------------------------------------------------ *
 * ByKey 开放 API（type=agyopen，2026-12-14 契约见平台《开放 API 文档》）：
 *   POST /open/v1/auth/token  {username,password} → {access_token, expires_in:3600}
 *   GET  /open/v1/intake/options → 模板/批次/额度（templateKey/templateRevision/batchId 从这取）
 *   POST /open/v1/intake/batches {requestId(uuid 幂等), templateKey, templateRevision, batchId,
 *        accounts:[{email, refresh_token, proxy_url?}]}（1-500 行/批）
 * 纪律：access_token/refresh_token 不落日志；429 退避（Retry-After）；
 *       requestId 一批一 UUID——重发同一批要复用 requestId 才会幂等，我们不复用（每轮是新批）。
 * ------------------------------------------------------------------ */
const agyTokens = new Map(); // targetId -> { scope, token, exp }

async function agyToken(t, { probe = false } = {}) {
  // Each probe authenticates the current draft and leaves the delivery token cache alone.
  const scope = probe ? '' : createHash('sha256').update(JSON.stringify([t.baseUrl, t.username, t.password])).digest('hex');
  const c = probe ? undefined : agyTokens.get(t.id);
  if (c?.scope === scope && c.exp > Date.now() + 60_000) return c.token;
  const r = await pushFetch(`${t.baseUrl}/open/v1/auth/token`, { method: 'POST', body: { username: t.username, password: t.password } });
  if (r.cfBlocked) throw new Error(CF_MSG);
  if (r.status === 429) throw new Error(`令牌限流（HTTP 429，Retry-After ${r.data?.retry_after || '?'}s）`);
  const tok = r.data?.access_token || r.data?.data?.access_token || '';
  if (!tok || r.status < 200 || r.status >= 300) {
    throw new Error(`令牌获取失败：HTTP ${r.status}${r.data?.error ? ` ${r.data.error}` : ''}${r.data?.error_description ? ` ${r.data.error_description}` : ''}`);
  }
  const ttl = Number(r.data?.expires_in || r.data?.data?.expires_in || 3600);
  if (!probe) agyTokens.set(t.id, { scope, token: tok, exp: Date.now() + ttl * 1000 });
  return tok;
}

/** options 响应解包：兼容 {templates:[…]} 与 {data:{templates:[…]}} 两种包装 */
function intakeOptions(data) {
  return data?.templates ? data : data?.data || {};
}

/** 批量录入逐条结果：把响应里可能的明细数组归一成 {email → 条目} */
function intakeItems(data) {
  const d = data?.results ? data : data?.data || data || {};
  const arr = d.results || d.items || d.accounts || d.list || (Array.isArray(d) ? d : null);
  const map = new Map();
  if (Array.isArray(arr)) {
    for (const it of arr) {
      const em = String(it?.email || it?.account || '').trim().toLowerCase();
      if (em) map.set(em, it);
    }
  }
  return map;
}

/** 单条录入结局判定：有明细按明细；无明细按 HTTP 批次成败 */
function intakeVerdict(http, item) {
  if (item) {
    const st = String(item.status || item.result || item.state || '').toLowerCase();
    const err = item.error || item.message || item.reason || item.detail || '';
    if (item.ok === true || /created|imported|success|ok|added/.test(st)) return { ok: true, remoteId: item.id || item.accountId || '' };
    if (/duplicate|exists|already|conflict/.test(st) || /duplicate|exists|already/i.test(String(err))) return { ok: true, duplicate: true };
    return { ok: false, error: String(err || st || '录入失败').slice(0, 140) };
  }
  if (http.status >= 200 && http.status < 300) return { ok: true };
  return { ok: false, error: `HTTP ${http.status}${http.data?.error ? ` ${http.data.error}` : ''}`.slice(0, 140) };
}

/** agyopen 批量推送：令牌 → 选项（模板+批次+额度）→ intake/batches 按 500 行切块 */
async function pushAgyOpen(t, accounts, { proxyMode }) {
  let token;
  try {
    token = await agyToken(t);
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 160) };
  }
  let opt;
  try {
    opt = await pushFetch(`${t.baseUrl}/open/v1/intake/options`, { bearer: token });
  } catch (e) {
    return { ok: false, error: `读取录入选项失败：${String(e?.message || e).slice(0, 120)}` };
  }
  if (opt.cfBlocked) return { ok: false, error: CF_MSG };
  if (opt.status === 401 || opt.status === 403) {
    agyTokens.delete(t.id);
    return { ok: false, error: `录入选项 HTTP ${opt.status}（令牌失效/权限不足）` };
  }
  if (!opt.isJson) return { ok: false, error: `录入选项 HTTP ${opt.status} 非 JSON` };
  const d = intakeOptions(opt.data);
  const templates = Array.isArray(d.templates) ? d.templates : [];
  const tpl = templates.find((x) => x.templateKey === (t.template || 'agy-json')) || templates[0];
  if (!tpl) return { ok: false, error: '目标无可用录入模板（templates 为空——可能暂停收号）' };
  const batch = (tpl.batches || []).find((b) => !t.batch || b.code === t.batch || b.batchId === t.batch) || (tpl.batches || [])[0];
  if (!batch) return { ok: false, error: `模板 ${tpl.templateKey} 下无可用批次` };
  if (d.quota && d.quota.canCreate === false) {
    return { ok: false, error: '目标额度不可用（quota.canCreate=false——需先 /intake/quota/claim 认领额度）' };
  }
  if (d.catalogueStale === true) {
    logger.warn(`推送 ${t.id}: 目标目录为缓存（catalogueStale）——上游暂时取不到，按缓存模板推`);
  }

  const pickProxy = makeProxyPicker(proxyMode, new Set()); // 开放API无远程代理清单可查
  const results = [];
  let pushed = 0, dup = 0, failed = 0, aborted = false;
  const requestId = crypto.randomUUID(); // 一批一幂等键（不复用——每轮都是新批）
  for (let i = 0; i < accounts.length; i += 500) {
    if (aborted) break;
    const chunk = accounts.slice(i, i + 500);
    const rows = [];
    for (const acc of chunk) {
      const rt = acc.agy?.refreshToken;
      if (!rt) { results.push({ id: acc.id, email: acc.email, ok: false, error: '无 refreshToken（未跑过授权）' }); failed++; continue; }
      const px = pickProxy(acc);
      const row = { email: String(acc.email || '').trim().toLowerCase(), refresh_token: rt };
      if (px.proxy) row.proxy_url = px.proxy;
      rows.push({ acc, row, px });
    }
    if (!rows.length) continue;
    let r;
    try {
      r = await pushFetch(`${t.baseUrl}/open/v1/intake/batches`, {
        method: 'POST', bearer: token,
        body: { requestId, templateKey: tpl.templateKey, templateRevision: tpl.templateRevision, batchId: batch.batchId, accounts: rows.map((x) => x.row) }
      });
    } catch (e) {
      r = { status: 0, data: null, raw: '', isJson: false, netErr: String(e?.message || e) };
    }
    if (r.cfBlocked || r.status === 503 || (r.status >= 500 && !r.isJson)) {
      aborted = true;
      const why = r.cfBlocked ? CF_MSG : `HTTP ${r.status} 服务端不可用`;
      logger.warn(`推送 ${t.id} 中止：${why}`);
      for (const { acc } of rows) {
        results.push({ id: acc.id, email: acc.email, ok: false, skipped: true, error: `批量中断（${why}）` });
        failed++;
      }
      continue;
    }
    if (r.status === 401 || r.status === 403) agyTokens.delete(t.id);
    if (r.status === 429) {
      aborted = true;
      const why = `HTTP 429 限流（Retry-After ${r.data?.retry_after || '?'}s）`;
      logger.warn(`推送 ${t.id} 中止：${why}`);
      for (const { acc } of rows) {
        results.push({ id: acc.id, email: acc.email, ok: false, skipped: true, error: why });
        failed++;
      }
      continue;
    }
    const items = intakeItems(r.data);
    const bulkErr = !items.size && !(r.status >= 200 && r.status < 300)
      ? String(r.data?.error || r.data?.message || r.raw || r.netErr || `HTTP ${r.status}`).slice(0, 140)
      : '';
    for (const { acc, px } of rows) {
      const verdict = intakeVerdict(r, items.get(String(acc.email).toLowerCase()));
      const v = bulkErr && !verdict.ok ? { ...verdict, error: bulkErr } : verdict;
      if (v.duplicate) dup++;
      else if (v.ok) pushed++;
      else failed++;
      results.push({ id: acc.id, email: acc.email, ...v, ...(px.note ? { note: px.note } : {}) });
      await recordPush(acc, t.id, { ok: Boolean(v.ok), remoteId: v.remoteId || '', error: v.ok ? '' : v.error || '' });
      logger[v.ok ? 'info' : 'warn'](`推送 ${t.id}: ${acc.email} → ${v.ok ? (v.duplicate ? '已存在跳过' : `入库 ${v.remoteId || 'ok'}`) : `失败 ${v.error}`}${px.note ? `（${px.note}）` : ''}`);
    }
  }
  return { ok: true, target: t.id, proxyMode, pushed, duplicate: dup, failed, aborted, results };
}

/** 连通性探测：matrixrouter=拉账号列表；agyopen=令牌+录入选项一次验掉 网络+凭据+模板/额度 */
export async function pushProbe({ type, baseUrl, token, username, password }) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) return { ok: false, error: 'baseUrl 为空' };
  if (type === 'agyopen') {
    if (!username || !password) return { ok: false, error: '用户名/密码为空' };
    try {
      const tok = await agyToken({ baseUrl: base, username, password }, { probe: true });
      const o = await pushFetch(`${base}/open/v1/intake/options`, { bearer: tok, timeoutMs: 15000 });
      if (o.cfBlocked) return { ok: false, error: CF_MSG };
      if (!o.isJson) return { ok: false, ms: o.ms, error: `录入选项 HTTP ${o.status} 非 JSON` };
      if (o.status < 200 || o.status >= 300) return { ok: false, ms: o.ms, error: `录入选项 HTTP ${o.status}` };
      const d = intakeOptions(o.data);
      const tpls = (d.templates || []).length;
      const batches = (d.templates || []).reduce((n, x) => n + (x.batches || []).length, 0);
      const q = d.quota || {};
      return {
        ok: true, ms: o.ms,
        detail: `模板 ${tpls} · 批次 ${batches} · 额度${q.canCreate === false ? '不可用' : '可创建'}${d.catalogueStale ? ' · 目录缓存' : ''}`
      };
    } catch (e) {
      const isTimeout = e?.name === 'AbortError';
      return { ok: false, error: isTimeout ? '连接超时' : String(e?.message || e).slice(0, 140) };
    }
  }
  if (!token) return { ok: false, error: 'admin token 为空' };
  try {
    const r = await pushFetch(`${base}/admin/oauth-accounts`, { token, timeoutMs: 15000 });
    if (r.status === 401 || r.status === 403) return { ok: false, ms: r.ms, error: `HTTP ${r.status} — token 无效或权限不足` };
    if (r.cfBlocked) return { ok: false, ms: r.ms, error: CF_MSG };
    if (!r.isJson) return { ok: false, ms: r.ms, error: `HTTP ${r.status} 非 JSON 响应${r.status === 503 ? '（网关无可用服务）' : ''}` };
    if (r.status < 200 || r.status >= 300) return { ok: false, ms: r.ms, error: `读取账号列表失败：HTTP ${r.status}` };
    const rows = mrAccountRows(r.data);
    return { ok: true, ms: r.ms, count: rows.length, detail: `现有 ${rows.length} 个订阅账号` };
  } catch (e) {
    const isTimeout = e?.name === 'AbortError';
    return { ok: false, error: isTimeout ? '连接超时' : `网络不可达: ${String(e?.message || e).slice(0, 120)}` };
  }
}

/** 代理串规范化成 MatrixRouter 接受的 `proto://user:pass@host:port` */
function mrProxyOf(acc) {
  const raw = effectiveProxyOf(acc);
  return mrProxyString(raw);
}

function mrProxyString(raw) {
  const p = parseProxy(raw);
  if (!p) return '';
  const auth = p.hasAuth ? `${encodeURIComponent(p.username)}:${encodeURIComponent(p.password || '')}@` : '';
  return `${p.protocol}://${auth}${p.host}:${p.port}`;
}

/* 代理策略（2026-12-14 用户裁决）：
   keep=保持账号当前生效代理（出口与登录会话一致，默认）；
   pool=从本地代理池随机取——交接纪律「每新号一条不同代理」：洗牌后按序分配，
        跳过 fail 条目与目标侧已有账号在用的 host:port，耗尽后回绕重用并记 note；
   none=不带 proxy 字段（走目标默认出口）。 */
function makeProxyPicker(mode, existingHosts) {
  if (mode === 'none') return () => ({ proxy: '', note: '' });
  if (mode !== 'pool') return (acc) => ({ proxy: mrProxyOf(acc), note: '' });
  const pool = listProxies().items.filter((x) => x.status !== 'fail');
  const fresh = pool.filter((x) => {
    const p = parseProxy(x.url);
    return p && !existingHosts.has(`${String(p.host).toLowerCase()}:${p.port}`);
  });
  const queue = [...fresh].sort(() => Math.random() - 0.5);
  if (!queue.length) return () => ({ proxy: '', note: `代理池无可用代理（${pool.length} 条池中 ${pool.filter((x) => x.status === 'fail').length} 条 fail）` });
  let wrapped = false;
  return () => {
    if (!queue.length) {
      if (wrapped) return { proxy: '', note: '' };
      queue.push(...fresh.sort(() => Math.random() - 0.5));
      wrapped = true;
    }
    const px = queue.shift();
    const proxy = mrProxyString(px?.url);
    return { proxy, note: wrapped ? '代理池耗尽，开始复用' : '' };
  };
}

const MR_ERR_KIND = [
  [/invalid_grant|refresh_failed/i, 'RT 已失效/被撤销（invalid_grant）'],
  [/tos_violation/i, 'Google 服务已停用（TOS_VIOLATION）'],
  [/project_failed/i, 'Code Assist 项目发现失败'],
  [/duplicate|already|exists/i, '已存在（duplicate）']
];

function mrErrKind(text) {
  const s = String(text || '');
  for (const [re, label] of MR_ERR_KIND) if (re.test(s)) return label;
  return s.slice(0, 140) || '未知错误';
}

/** 推送一批账号到目标（matrixrouter / agyopen 两种契约）。返回逐号结果 + 汇总。 */
export async function pushAccounts(targetId, accounts, { format = '', proxyMode = 'keep' } = {}) {
  const t = targetOf(targetId);
  if (!t) return { ok: false, error: `推送目标不存在: ${targetId}` };
  if (!t.enabled) return { ok: false, error: '目标已停用' };
  const fmt = format || t.format || 'antigravity';
  if (fmt !== 'antigravity') return { ok: false, error: `凭证格式 ${fmt} 尚未实现` };
  if (t.type === 'agyopen') {
    if (!t.baseUrl || !t.username || !t.password) return { ok: false, error: '目标未配置完整（baseUrl/username/password）' };
    return pushAgyOpen(t, accounts, { proxyMode });
  }
  if (t.type !== 'matrixrouter') return { ok: false, error: `目标类型 ${t.type} 尚未实现` };
  if (!t.baseUrl || !t.token) return { ok: false, error: '目标未配置完整（baseUrl/token）' };

  /* 先拉名单去重——交接纪律：拉单失败绝不能当成空名单继续推 */
  let existing = null;
  const existingHosts = new Set();
  try {
    const r = await pushFetch(`${t.baseUrl}/admin/oauth-accounts`, { token: t.token });
    if (r.status === 401 || r.status === 403) return { ok: false, error: `拉取账号列表失败：HTTP ${r.status}（token 无效/权限不足）` };
    if (!r.isJson) return { ok: false, error: `拉取账号列表失败：HTTP ${r.status}${r.status === 503 ? '（网关无可用服务，稍后再试）' : ''}` };
    const rows = mrAccountRows(r.data);
    existing = new Set(rows.map(mrEmailOf).filter(Boolean));
    /* 目标侧在用的代理 host:port——pool 模式随机取时避开，别让两个号挤同一出口 */
    for (const row of rows) {
      const raw = row?.proxyHost || row?.proxy || row?.proxy_ip || '';
      const p = parseProxy(raw) || (raw ? parseProxy(`socks5://${raw}`) : null);
      if (p?.host && p?.port) existingHosts.add(`${String(p.host).toLowerCase()}:${p.port}`);
    }
  } catch (e) {
    return { ok: false, error: `拉取账号列表失败：${String(e?.message || e).slice(0, 120)}` };
  }

  const pickProxy = makeProxyPicker(proxyMode, existingHosts);
  const results = [];
  let pushed = 0, dup = 0, failed = 0, aborted = false;
  for (const acc of accounts) {
    if (aborted) { results.push({ id: acc.id, email: acc.email, ok: false, skipped: true, error: '前序中断（服务端不可用）' }); continue; }
    const rt = acc.agy?.refreshToken;
    if (!rt) { results.push({ id: acc.id, email: acc.email, ok: false, error: '无 refreshToken（未跑过授权）' }); failed++; continue; }
    const email = String(acc.email || '').trim().toLowerCase();
    if (existing.has(email)) {
      results.push({ id: acc.id, email: acc.email, ok: true, duplicate: true });
      dup++;
      await recordPush(acc, t.id, { ok: true, note: 'duplicate' });
      continue;
    }
    const body = {
      refresh_token: rt,
      label: email,
      auto_provision: { group: t.group || 'shared' }
    };
    const px = pickProxy(acc);
    if (px.proxy) body.proxy = px.proxy;
    const project = acc.agy?.unlock?.project;
    if (project) body.project_id = project;

    let row;
    try {
      const r = await pushFetch(`${t.baseUrl}/admin/oauth/antigravity/import`, { method: 'POST', token: t.token, body });
      /* 网关没活服务（503+HTML/非 JSON）——停整批，不归因账号 */
      if (r.status === 503 || (r.status >= 500 && !r.isJson)) {
        aborted = true;
        row = { ok: false, error: `HTTP ${r.status} 服务端不可用，剩余账号已停推` };
        logger.warn(`推送 matrixrouter 中止：HTTP ${r.status}（网关无可用服务）`);
      } else if (r.status === 409 || /duplicate|already|exists/i.test(JSON.stringify(r.data || r.raw || ''))) {
        row = { ok: true, duplicate: true };
      } else if (r.status >= 200 && r.status < 300) {
        const d = r.data?.data || r.data || {};
        const errText = d.error || d.code || '';
        if (errText) {
          const kind = mrErrKind(errText);
          row = /duplicate|exists/i.test(String(errText)) ? { ok: true, duplicate: true } : { ok: false, error: kind };
        } else {
          row = { ok: true, remoteId: d.id || '', providerId: d.provider_id || '' };
        }
      } else {
        const errText = r.data?.error || r.data?.code || r.data?.message || r.raw || `HTTP ${r.status}`;
        row = { ok: false, error: mrErrKind(errText) };
      }
    } catch (e) {
      row = { ok: false, error: e?.name === 'AbortError' ? '请求超时' : String(e?.message || e).slice(0, 140) };
    }

    if (row.duplicate) dup++;
    else if (row.ok) { pushed++; existing.add(email); }
    else if (!aborted) failed++;
    else failed++;
    results.push({ id: acc.id, email: acc.email, ...row, ...(px.note ? { note: px.note } : {}) });
    await recordPush(acc, t.id, { ok: Boolean(row.ok), remoteId: row.remoteId || '', providerId: row.providerId || '', error: row.ok ? '' : row.error || '' });
    logger[row.ok ? 'info' : 'warn'](`推送 ${t.id}: ${acc.email} → ${row.ok ? (row.duplicate ? '已存在跳过' : `入库 ${row.remoteId || 'ok'}`) : `失败 ${row.error}`}${px.note ? `（${px.note}）` : ''}`);
  }
  return { ok: true, target: t.id, proxyMode, pushed, duplicate: dup, failed, aborted, results };
}

/** 推送结果落账号（acc.push.<targetId>）——行内/抽屉可透出最近一次推送态 */
async function recordPush(acc, targetId, { ok, remoteId = '', providerId = '', error = '', note = '' }) {
  try {
    const cur = getAccount(acc.id)?.push || {};
    await patchAccount(acc.id, {
      push: { ...cur, [targetId]: { ok, remoteId, providerId, error, note, at: Date.now() } }
    });
  } catch { /* 落账失败不遮蔽推送结果 */ }
}
