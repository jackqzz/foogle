import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
const qrReportHtml = fs.readFileSync(new URL('./qr-report.html', import.meta.url), 'utf8');
import { config, abs, saveConfig, reloadConfig, ensureRuntimeDirs, bootstrapSettings } from './config.js';
import { maskConfig, stripMaskedSecrets, unmaskField } from './config-secrets.js';
import { logger, logs, bus as logBus } from './util/log.js';
import { SmsBower, resetSmsBower, smsBower } from './google/smsbower.js';
// 接码手工流程的进程内状态（重启即空）：id → { phone, country, service, at, lastState, lastCode, lastText }
// 不落库：号码是短生命周期资源，进程重启后本就该重新取号。
const smsActive = new Map();
import { loadCountries, loadServices } from './google/sms-catalog.js';
import {
  listAccounts,
  getAccount,
  importAccounts,
  idForEmail,
  patchAccount,
  addHistory,
  removeAccounts,
  removeAccountsEx,
  stats as storeStats,
  STATUS,
  listProxies,
  importProxies,
  removeProxyIds,
  assignProxiesFromPool,
  unassignProxy,
  setProxyInfo,
  bindProxyToAccount,
  sessionKeyOf
, getPoolContainer, effectiveProxyOf, deadReasonOf, isDeadAccount, agyUnlockedOf, qrStatsSnapshot, softRemoveAccounts, restoreAccounts, markAccountsExternal,
  channelOverview,
  channelScanDaily,
  qrSessionActive, qrSessionClaim, qrSessionRelease, qrSessionVerifying, qrSessionResolve, qrSessionList, qrSessionEnsure } from './store.js';
import { runner, ACTIONS, QR_REFRESH_LIMIT, QR_REFRESH_INTERVAL_MS } from './runner.js';
import {
  listUsers, getUser, getUserByEmail, countUsers, createUser, setUserRole, setUserPassword, removeUser,
  authenticate, createSession, userForToken, destroySession, ensureBootstrapAdmin,
  bindAccountToChannelUser, channelUserCanSeeAccount, channelUserSessionVisible,
  channelUserStats, listChannelUsers
} from './store.js';
import {
  USER_ROLES, ROLE_LABEL, can, readCookie, sessionCookie, clearSessionCookie, SESSION_COOKIE, makePassword
} from './auth.js';
import { fingerprintFor, fingerprintSummary, chromeMajor } from './fingerprint.js';
import { parseProxy, checkProxy, checkProxyGeo, maskProxy } from './proxy.js';
import { describe as describeTotp, secretFromUri } from './totp.js';
import { sameGoogleAccount } from './util/gmail.js';
import {
  liveSessions,
  getSession,
  isSessionAlive,
  closeSession,
  focusSession,
  profileSize,
  profileStats,
  deleteProfile,
  ensureChildrenEnv,
  destroyAccountEnvs
} from './browser.js';


const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');

bootstrapSettings();
ensureRuntimeDirs();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

const loginPageHtml = () => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>登录 · foogle</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}
  .box{width:340px;padding:26px 24px;background:#161b22;border:1px solid #30363d;border-radius:14px;box-shadow:0 12px 32px rgba(0,0,0,.4)}
  h1{margin:0 0 4px;font-size:19px;display:flex;align-items:center;gap:9px}
  .logo{width:26px;height:26px;border-radius:7px;background:#238636;color:#fff;display:flex;
    align-items:center;justify-content:center;font-size:14px;font-weight:700}
  p{margin:0 0 18px;color:#8b949e;font-size:12px}
  label{display:block;font-size:12px;color:#8b949e;margin:12px 0 5px}
  input{width:100%;padding:9px 11px;border-radius:8px;border:1px solid #30363d;background:#0d1117;
    color:#e6edf3;font-size:13px;outline:none}
  input:focus{border-color:#58a6ff}
  button{width:100%;margin-top:18px;padding:10px;border:0;border-radius:8px;background:#238636;
    color:#fff;font-size:13px;font-weight:600;cursor:pointer}
  button:disabled{opacity:.6;cursor:default}
  .err{margin-top:12px;color:#f85149;font-size:12px;min-height:16px}
</style>
<form class="box" id="f">
  <h1><span class="logo">F</span>Foogle 登录</h1>
  <p>账号由后台管理员创建，不开放注册</p>
  <label for="email">邮箱</label>
  <input id="email" type="email" autocomplete="username" autofocus required>
  <label for="password">密码</label>
  <input id="password" type="password" autocomplete="current-password" required>
  <button id="go" type="submit">登录</button>
  <div class="err" id="err"></div>
</form>
<script>
const f=document.getElementById('f'),err=document.getElementById('err'),go=document.getElementById('go');
f.onsubmit=async(e)=>{
  e.preventDefault();err.textContent='';go.disabled=true;
  try{
    const r=await fetch('/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({email:document.getElementById('email').value.trim(),password:document.getElementById('password').value})});
    const j=await r.json().catch(()=>({}));
    if(!j.ok){err.textContent=j.error||'登录失败';go.disabled=false;return;}
    location.href=j.redirect||'/';
  }catch(ex){err.textContent='网络错误，请重试';go.disabled=false;}
};
</script>`;

const readBody = (req, limit = 8 * 1024 * 1024) => {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error(`JSON 解析失败: ${e.message}`));
      }
    });
    req.on('error', reject);
  });
}

/* ------------------------------------------------------------------ *
 * 母子账号：视图辅助 + store.js 未就绪时的兜底默认值
 *   role/parentId/parentEmail/capacity/inviteState/groupKey 全部容错读取，
 *   任何字段缺失都不会抛错，老数据结构照常出视图。
 * ------------------------------------------------------------------ */
const DEFAULT_CAPACITY = 5;
const ROLE_SET = new Set(['master', 'child', 'standalone']);
// 单账号浏览器覆盖白名单：'' = 跟随全局 browserMode
const ACCOUNT_BROWSERS = ['', 'chrome', 'edge', 'system'];

// listAccounts() 是读 JSON 的，视图里逐个账号算 slots 会 N 次全表读；
// 同一个请求内复用一份快照（默认 150ms TTL），需要绝对新鲜时传 0。
let snapCache = { ts: 0, list: [] };

function snapshotAccounts(maxAgeMs = 150) {
  const now = Date.now();
  if (!Array.isArray(snapCache.list) || now - snapCache.ts > maxAgeMs) {
    try {
      snapCache = { ts: now, list: listAccounts() };
    } catch {
      snapCache = { ts: now, list: Array.isArray(snapCache.list) ? snapCache.list : [] };
    }
  }
  return snapCache.list;
}

function capOf(acc) {
  const n = Number(acc?.capacity);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_CAPACITY;
}

/**
 * 角色推断（老数据兜底）：
 *   有 parentId 且不是显式母号        → child
 *   显式 master / 被别的记录引用为父号 → master
 *   显式 child / standalone          → 原样
 *   什么都没有                        → standalone
 */
function roleOf(acc, all = []) {
  if (!acc) return 'standalone';
  const raw = String(acc.role || '').trim();
  if (acc.parentId && raw !== 'master') return 'child';
  if (raw === 'master') return 'master';
  if (Array.isArray(all) && all.some((a) => a && a.id !== acc.id && a.parentId === acc.id)) return 'master';
  if (ROLE_SET.has(raw)) return raw;
  return 'standalone';
}

function childrenOf(all, masterId) {
  if (!masterId || !Array.isArray(all)) return [];
  return all.filter((a) => a && a.id !== masterId && a.parentId === masterId);
}

/** 母号槽位：一律用 listAccounts() 现算，不读记录里可能过期的缓存值 */
function slotsFor(acc, all = []) {
  const capacity = capOf(acc);
  const used = childrenOf(all, acc?.id).length;
  return { used, capacity, free: Math.max(0, capacity - used), overCapacity: used > capacity };
}

function groupKeyOf(acc, role) {
  const raw = String(acc?.groupKey || '').trim();
  if (raw) return raw;
  if (role === 'master') return `m:${acc.id}`;
  if (role === 'child' && acc?.parentId) return `m:${acc.parentId}`;
  return '';
}

function cmpEmail(a, b) {
  return String(a?.email || '').localeCompare(String(b?.email || ''), 'en', { sensitivity: 'base' });
}

function toIdList(v) {
  if (!Array.isArray(v)) return [];
  return [...new Set(v.map((x) => String(x ?? '').trim()).filter(Boolean))];
}

/** 上溯父链（防环：seen 去重） */
function ancestorIds(id, all = []) {
  const byId = new Map((all || []).map((a) => [a.id, a]));
  const seen = new Set([id]);
  const out = [];
  let cur = byId.get(id);
  while (cur && cur.parentId) {
    if (seen.has(cur.parentId)) break;
    seen.add(cur.parentId);
    out.push(cur.parentId);
    cur = byId.get(cur.parentId);
  }
  return out;
}

function filterByRole(list, role) {
  if (!role) return list;
  const want = String(role);
  return list.filter((a) => {
    const r = ROLE_SET.has(a?.role) ? a.role : 'standalone';
    return r === want;
  });
}

/**
 * 诊断口径：liveSessions 表里「挂着几条」和「其中真正还活着几条」是两个概念。
 * 浏览器退出后记录会留在 Map 里直到 ensureSession/closeSession 清理，
 * 所以 /api/health 同时报 size 与 alive，排查时不会把「表里有」误读成「实例活着」。
 */
function countAliveSessions() {
  let alive = 0;
  for (const id of liveSessions.keys()) {
    const s = getSession(id);
    if (s && isSessionAlive(s)) alive++;
  }
  return alive;
}

function accountView(acc, { secrets = false, snapshot = null, role: roleOverride = '' } = {}) {
  const fp = fingerprintFor(acc);
  // 判活：liveSessions 里挂着一条记录 ≠ 这个实例还能用。
  // 浏览器退出后 Map 里仍留着 session 对象（ensureSession 要等下次动作才自愈），
  // 旧代码只看 key 存不存在，于是「有窗口」徽标会对已退出的实例常亮 ——
  // 这正是用户反复抱怨「点了没反应」的观感来源之一。
  // 一次取值 + 一次判活，live 与 liveKind 共用，不重复调用 getSession。
  // 子号容器：查的是容器键（container:<parentId>）——容器窗开着，子号才算"有窗"
  const liveSession = getSession(sessionKeyOf(acc));
  const live = Boolean(liveSession && isSessionAlive(liveSession));
  const all = Array.isArray(snapshot) ? snapshot : snapshotAccounts();
  const role = ROLE_SET.has(roleOverride) ? roleOverride : roleOf(acc, all);
  const parentEmail =
    acc.parentEmail ||
    (acc.parentId ? all.find((a) => a && a.id === acc.parentId)?.email || '' : '');
  const view = {
    id: acc.id,
    email: acc.email,
    label: acc.label,
    tags: acc.tags || [],
    // 单账号浏览器覆盖：'' = 跟随全局 browserMode，否则 chrome｜edge｜system
    browser: acc.browser || '',
    status: acc.status,
    statusLabel: STATUS[acc.status] || acc.status,
    statusDetail: acc.statusDetail,
    statusAt: acc.statusAt,
    lastLoginAt: acc.lastLoginAt,
    lastCheckAt: acc.lastCheckAt,
    proxy: acc.proxy,
    proxyMasked: acc.proxy ? maskProxy(parseProxy(acc.proxy)) : '',
    proxyInfo: acc.proxyInfo || null,
    hasPassword: Boolean(acc.password),
    hasTotp: Boolean(acc.totp),
    /* 行内直显密码（2026-12-07 用户裁决）：不再门控 secrets——面板是无鉴权本机工具，
       db.json 本就明文，列表带密码只是少一次点击，不改变安全模型 */
    password: acc.password || '',
    createdAt: acc.createdAt || 0,
    /* QR 截图存在性（2026-12-10）：manual_qr 但无图的残留状态别渲染死链接 */
    hasQr: fs.existsSync(`${process.cwd()}/data/qr/${acc.id}.png`),
    totp: secrets ? acc.totp : undefined,
    recovery: secrets ? acc.recovery : undefined,
    stats: acc.stats || {},
    // 判活后的结果：死 session 既不算 live，也不再把 kind=edge 泄漏给 UI
    live: live,
    liveKind: live ? liveSession?.kind || '' : '',
    fingerprint: fingerprintSummary(fp),
    timezone: fp.timezone,
    locale: fp.locale,
    profileBytes: live ? undefined : undefined,
    history: (acc.history || []).slice(-8).reverse(),
    // —— 母子账号字段（缺失时给默认值，store.js 未就绪也能出视图） ——
    role,
    parentId: acc.parentId || '',
    parentEmail,
    poolContainerId: acc.poolContainerId || '', // 池容器归属（2026-12-07 池化）
    /* 渠道归属（2026-12-14 操作即绑定，同日改制为系统账号 id）：
       channelUserId = 所属渠道账号 id，空 = 未绑定（公共池，所有渠道账号可见）。
       channelId 是改制前的旧字段，读侧继续兼容（两者语义相同，新写入只写 channelUserId）。 */
    channelUserId: acc.channelUserId || acc.channelId || '',
    channelId: acc.channelUserId || acc.channelId || '',
    channelBoundAt: Number(acc.channelBoundAt || 0),
    /* 导入人（2026-12-14 用户裁决）：执行导入的登录账号 id，空 = 系统自动建档。
       账号页「导入人」列与筛选靠它，不同管理员各记各的。 */
    importedBy: acc.importedBy || '',
    importedAt: Number(acc.importedAt || 0),
    /* 外部使用标记（2026-12-14）：导出交付的号从系统视野抽走——专属「外部」视图才看得到 */
    external: Boolean(acc.external),
    externalAt: acc.externalAt || 0,
    externalBy: acc.externalBy || '',
    poolContainerName: acc.poolContainerId ? (getPoolContainer(acc.poolContainerId)?.name || acc.poolContainerId) : '',
    childrenProfileId: acc.childrenProfileId || '', // 母号专属：子号容器环境 id（无=未建）
    childrenProfileName: acc.childrenProfileName || '', // 手动指定的 Roxy 窗口名称
    childrenProfileCustom: Boolean(acc.childrenProfileCustom),
    containerJar: Array.isArray(acc.containerJar) ? acc.containerJar : [],
    capacity: capOf(acc),
    inviteState: acc.inviteState || 'none',
    familyKicks: Array.isArray(acc.familyKicks) ? acc.familyKicks.slice(0, 50) : [],
    removedChildren: Array.isArray(acc.removedChildren) ? acc.removedChildren.slice(0, 200) : [],
    inspect: acc.inspect || null, // 母号侦察：{family, payments, checkedAt}（login 成功自动跑，见 google/inspect.js）
    agy: acc.agy
      ? {
          // 反重力：refreshToken 属于密钥——仅 secrets 视图（抽屉详情接口）才下发
          refreshToken: secrets ? acc.agy.refreshToken || '' : Boolean(acc.agy.refreshToken),
          authorizedAt: acc.agy.authorizedAt || 0,
          state: acc.agy.state || 'unknown',
          detail: acc.agy.detail || '',
          checkedAt: acc.agy.checkedAt || 0,
          // 解锁态（loadCodeAssist）+ 云服务态（cloudcheck）+ 授权调用遥测——非密钥直接透传
          unlock: acc.agy.unlock || null,
          shell: acc.agy.shell || null,
          requestProbe: acc.agy.requestProbe || null,
          lastAuthStats: acc.agy.lastAuthStats || null,
          /* 额度（agyquota 落盘）：曾漏发白名单导致面板永不显示（2026-12-14 实证） */
          quota: acc.agy.quota || null
        }
      : null,
    // 人机检测档案：{state:'ok'|'dead'|'unknown', reason, detail, checkedAt}
    // 仅子号有值；dead = 登录撞人机挑战判死，DEAD_GATE 拒一切凭据动作
    screen: acc.screen || null,
    // 推送记录（2026-12-14）：{<targetId>:{ok,remoteId,providerId,error,at}}——非密钥，列表直透
    push: acc.push || null,
    groupKey: groupKeyOf(acc, role)
  };
  if (role === 'master') view.slots = slotsFor(acc, all);
  return view;
}

/**
 * importAccounts 结果整形：新版 store.js 八个键原样透传；
 * 老版只返回 {added,updated,skipped,items}，这里补默认值，绝不改写已有值。
 */
function normalizeImportResult(result, wantDryRun) {
  const r = result && typeof result === 'object' ? result : {};
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const arr = (v) => (Array.isArray(v) ? v : []);
  const out = {
    // 先铺 store.js 的原始返回（含它以后新增的键），再用本层默认值补齐契约键
    ...r,
    added: num(r.added),
    updated: num(r.updated),
    skipped: num(r.skipped),
    dryRun: r.dryRun === undefined ? Boolean(wantDryRun) : Boolean(r.dryRun),
    conflicts: arr(r.conflicts),
    errors: arr(r.errors),
    warnings: arr(r.warnings),
    groups: arr(r.groups),
    items: arr(r.items)
  };
  // 老 store 不认 dryRun：真写入发生了就补一条 warning，别让前端误以为没落库
  if (wantDryRun && r.dryRun === undefined && (out.added || out.updated)) {
    out.warnings.push({
      line: 0,
      email: '',
      code: 'dry_run_unsupported',
      message: 'store.js 尚未实现 dryRun，本次已真实写入'
    });
  }
  return out;
}

/* QR 认领锁（扫码台防竞争，2026-12-10 用户裁决）：QR 默认盖着不显示，
   操作员点击认领后才对其可见；认领 lease 120s，持有者轮询续租；
   账号离开 manual_qr 即失效。防止多人同时扫同一张码白扫。 */
const QR_CLAIM_MS = 120_000;
/* 认领归属 = 扫码会话实体（qrSessions，重启不丢）。租约语义不变：claimedAt 超 lease 视为无人持码。 */
function qrClaimLive(accountId) {
  const s = qrSessionActive(accountId);
  if (!s || !s.owner) return null;
  if (Date.now() - s.claimedAt > QR_CLAIM_MS) return null;
  return { owner: s.owner, at: s.claimedAt };
}

/* ------------------------------------------------------------------ *
 * 登录与权限（2026-12-14 用户裁决：系统账号体系取代 Basic 口令 + 扫码身份 + 渠道 key）
 * ------------------------------------------------------------------
 * - 全站登录：除 /login、静态资源、/api/auth/* 外都要求有效会话 Cookie。
 * - 角色：super 超级管理员 / admin 管理员 / channel 渠道。
 * - channel 角色只能进扫码台（/qrs、/qrc、/qr/:id）与「导入账号」；
 *   访问其它控制台路径一律 302 到 /qrc（页面）或 403（API）。
 * - 旧 config.auth.password 的 Basic 鉴权已废弃；config.auth 现在只承载「首个超管自举」
 *   凭据（adminEmail / adminPassword，config/settings.json）——空库首启时建 super 用一次。
 * ------------------------------------------------------------------ */

/** 不需要登录即可访问的路径（登录页、静态资源、认证端点、健康检查）。 */
const AUTH_PUBLIC = [
  ['GET', /^\/login$/],
  ['POST', /^\/api\/auth\/login$/],
  ['POST', /^\/api\/auth\/logout$/],
  ['GET', /^\/api\/auth\/me$/],
  ['GET', /^\/api\/health$/]
];
/** 静态资源匿名可读：登录页要引 CSS；app.js 无密钥（真正数据都在 /api 后面）。 */
const STATIC_PUBLIC = /^\/(?:style\.css|app\.js|container-workbench\.js|favicon\.ico)$/;

function isPublicPath(method, p) {
  if (AUTH_PUBLIC.some(([m, re]) => m === method && re.test(p))) return true;
  return method === 'GET' && STATIC_PUBLIC.test(p);
}

/** 从 Cookie 解析当前登录用户；无会话返回 null。 */
function currentUser(req) {
  return userForToken(readCookie(req, SESSION_COOKIE));
}

/** 渠道角色可达的路径：扫码台与导入。其余一律挡。 */
function channelAllowed(method, p) {
  if (method === 'GET' && (/^\/(?:qrs|qrc(?:\/[^/]+)?|qr\/[^/]+)$/.test(p))) return true;
  if (p === '/api/qr-queue' && method === 'GET') return true;
  if (/^\/api\/accounts\/[^/]+\/(?:qr\.png|qr-status|qr-claim|qr-release|qr-refresh|qr-resolve|gcpunlock)$/.test(p)) return true;
  if (p === '/api/accounts/import' && method === 'POST') return true;
  if (p === '/api/auth/me' || p === '/api/auth/logout') return true;
  if (p === '/api/channels/mine' && method === 'GET') return true;
  if (p === '/api/channels/scans' && method === 'GET') return true; // 本渠道扫码按日统计
  if (/^\/api\/accounts\/[0-9a-f]+$/.test(p) && method === 'GET') return true; // 抽屉详情（只读自己的号）
  return false;
}

/** 「以某渠道身份查看」解析（2026-12-14 用户裁决）。
 *  渠道页点渠道 ID → /qrs?cid=<渠道账号id>：管理员看到的页面必须与该渠道本人登录后**完全一致**
 *  （同一套作用域规则、同一份数据）。cid 只对超管/管理员生效——渠道角色永远只能看自己，
 *  带了别人的 cid 也无效（防越权）。返回 channel 用户对象或 null。
 *  cid 不存在 / 不是渠道角色 → 返回 null（退回全量，并在响应里标 cidInvalid 供页面提示）。 */
function viewAsChannel(req, url) {
  if (!req.user) return null;
  if (req.user.role === 'channel') return req.user;
  const cid = String(url.searchParams.get('cid') || '').trim();
  if (!cid) return null;
  const u = getUser(cid);
  return u && u.role === 'channel' ? { id: u.id, email: u.email, role: 'channel' } : null;
}

/** 动作发起人（2026-12-14）：cid 视图下管理员代渠道操作——认领/确认/记账都算该渠道的。
 *  渠道角色恒为自己；超管/管理员带合法 cid 则代为渠道；否则本人。 */
function actingUser(req, url) {
  return viewAsChannel(req, url) || req.user;
}

/** 管理员不能做的写操作（与超级管理员的唯一差别之外的部分在 /api/users 里判定）。 */
const ADMIN_DENIED = [
  ['POST', /^\/api\/stop-all$/],
  ['POST', /^\/api\/shutdown$/]
];

/** 扫码台（/qrs）「导入账号」入口开关。
 *  2026-12-14 用户裁决：渠道页面先关闭导入功能——置 false 即整块隐藏（按钮 + 粘贴框），
 *  需要恢复时改回 true 重启即可，不用回滚代码。只影响前端入口，接口本身保留。 */
const QR_IMPORT_ENABLED = false;

/** 配置文件对外视图：所有密钥（auth 口令 / roxy / adspower / sms / push token）
 *  一律以掩码下发，见 src/config-secrets.js#maskConfig。 */
function safeConfig() {
  return maskConfig(config);
}

function isHtmlNav(req) {
  return String(req.headers.accept || '').includes('text/html') && req.method === 'GET';
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = url.pathname;
  const method = req.method.toUpperCase();

  try {
    /* ---------------- 登录门：除登录页/静态资源/认证端点外都要求会话 Cookie ---------------- */
    req.user = currentUser(req);
    if (!isPublicPath(method, p)) {
      if (!req.user) {
        if (isHtmlNav(req)) {
          res.writeHead(302, { location: '/login', 'cache-control': 'no-store' });
          res.end();
          return;
        }
        return sendJson(res, 401, { ok: false, error: '未登录', needLogin: true });
      }
      /* 渠道角色：只放行扫码台与导入，其余页面 302 到 /qrs、API 403 */
      if (req.user.role === 'channel' && !channelAllowed(method, p)) {
        if (isHtmlNav(req)) {
          res.writeHead(302, { location: '/qrs', 'cache-control': 'no-store' });
          res.end();
          return;
        }
        return sendJson(res, 403, { ok: false, error: '渠道账号只能访问扫码台' });
      }
      /* 管理员不能停服/关站（运维级操作留给超级管理员） */
      if (req.user.role === 'admin' && ADMIN_DENIED.some(([m, re]) => m === method && re.test(p))) {
        return sendJson(res, 403, { ok: false, error: '管理员无权执行该操作' });
      }
    }

    /* ---------------- 登录页 ---------------- */
    if (method === 'GET' && p === '/login') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(loginPageHtml());
    }

    /* ---------------- 认证端点 ---------------- */
    if (method === 'POST' && p === '/api/auth/login') {
      const body = await readBody(req).catch(() => ({}));
      const email = String(body.email || '').trim();
      const password = String(body.password || '');
      const user = authenticate(email, password);
      if (!user) return sendJson(res, 401, { ok: false, error: '邮箱或密码不正确' });
      const token = await createSession(user.id, { ua: String(req.headers['user-agent'] || '') });
      res.setHeader('set-cookie', sessionCookie(token, { secure: false }));
      return sendJson(res, 200, { ok: true, user, redirect: user.role === 'channel' ? '/qrs' : '/' });
    }
    if (method === 'POST' && p === '/api/auth/logout') {
      await destroySession(readCookie(req, SESSION_COOKIE));
      res.setHeader('set-cookie', clearSessionCookie());
      return sendJson(res, 200, { ok: true });
    }
    if (method === 'GET' && p === '/api/auth/me') {
      if (!req.user) return sendJson(res, 200, { ok: true, user: null });
      return sendJson(res, 200, {
        ok: true,
        user: req.user,
        caps: {
          console: can(req.user, 'console'),
          scan: can(req.user, 'scan'),
          usersRead: can(req.user, 'users.read'),
          usersCreateSuper: can(req.user, 'users.create.super'),
          usersCreateAdmin: can(req.user, 'users.create.admin'),
          usersCreateChannel: can(req.user, 'users.create.channel'),
          usersRoleChange: can(req.user, 'users.role.change'),
          usersDelete: can(req.user, 'users.delete'),
          usersPasswordChange: can(req.user, 'users.password.change'),
          accountsImport: can(req.user, 'accounts.import')
        }
      });
    }

    /* ---------------- 静态资源（public 目录下任意文件） ---------------- */
    if (method === 'GET' && !p.startsWith('/api/')) {
      const rel = p === '/' ? 'index.html' : decodeURIComponent(p.replace(/^\//, ''));
      const file = path.resolve(PUBLIC, rel);
      if (file.startsWith(PUBLIC + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, {
          'content-type': MIME[path.extname(file)] || 'application/octet-stream',
          'cache-control': 'no-store'
        });
        fs.createReadStream(file).pipe(res);
        return;
      }
    }

    /* ---------------- SSE ---------------- */
    if (method === 'GET' && p === '/api/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

      const send = (ev, payload) => {
        try {
          res.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
        } catch {
          /* 客户端已断开 */
        }
      };

      const onLog = (e) => send('log', e);
      const onAccount = (a) => send('account', accountView(getAccount(a.id) || a));
      const onAccounts = () => send('accounts', { ts: Date.now() });
      const onJob = (j) => send('job', j);
      const onJobs = (list) => send('jobs', list);

      logBus.on('log', onLog);
      logBus.on('account', onAccount);
      logBus.on('status', onAccounts);
      logBus.on('accounts', onAccounts);

      runner.on('job', onJob);
      runner.on('jobs', onJobs);
      runner.on('accounts', onAccounts);


      const ping = setInterval(() => send('ping', { ts: Date.now() }), 20000);
      req.on('close', () => {
        clearInterval(ping);
        logBus.off('log', onLog);
        logBus.off('account', onAccount);
        logBus.off('status', onAccounts);
        logBus.off('accounts', onAccounts);

        runner.bus.off('job', onJob);
        runner.bus.off('jobs', onJobs);
        runner.bus.off('accounts', onAccounts);

      });
      return;
    }

    /* ---------------- 账号 ---------------- */
    if (method === 'GET' && p === '/api/accounts') {
      const secrets = url.searchParams.get('secrets') === '1';
      const filter = {
        status: url.searchParams.get('status') || undefined,
        q: url.searchParams.get('q') || undefined,
        /* 导入人筛选：?importedBy=<登录账号id|none> */
        importedBy: url.searchParams.get('importedBy') || undefined
      };
      /* 外部使用专属视图：external=1 → 只看标外部的号（扁平列表，不走树） */
      const extOnly = ['1', 'true', 'yes'].includes(String(url.searchParams.get('external') || '').toLowerCase());
      if (extOnly) filter.onlyExternal = true;
      const treeMode = !extOnly && ['1', 'true', 'yes'].includes(
        String(url.searchParams.get('tree') || '').toLowerCase()
      );

      /* ------- 母子树视图（不传 tree 时下面的扁平响应完全不变） ------- */
      if (treeMode) {
        const all = snapshotAccounts(0);
        const matched = new Set(listAccounts(filter).map((a) => a.id));
        /* 导入人筛选是「只看这些号」的严格语义：命中的母号也不展开整组，
           否则会连带看到挂在这个母号下、别人导入的子号。
           状态/搜索等其它筛选仍沿用「母号命中 → 展开整组」的历史契约。 */
        const strictMatch = Boolean(filter.importedBy);

        const byParent = new Map();
        for (const a of all) {
          if (!a.parentId || a.parentId === a.id) continue;
          if (!byParent.has(a.parentId)) byParent.set(a.parentId, []);
          byParent.get(a.parentId).push(a);
        }

        const tree = [];
        const placed = new Set(); // 已归入某个母节点的账号 id
        for (const acc of all) {
          if (roleOf(acc, all) !== 'master') continue;
          const kidsAll = (byParent.get(acc.id) || [])
            .slice()
            .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
          const selfMatched = matched.has(acc.id);
          // 过滤同时作用于母号与子号：母号命中 → 展开整组；否则只保留命中的子号
          const kids = selfMatched && !strictMatch ? kidsAll : kidsAll.filter((k) => matched.has(k.id));
          if (!selfMatched && !kids.length) continue; // 母号与所有子号都没命中 → 整组不出现
          placed.add(acc.id);
          for (const k of kids) placed.add(k.id);
          tree.push({
            ...accountView(acc, { secrets, snapshot: all, role: 'master' }),
            slots: slotsFor(acc, all),
            children: kids.map((k) => accountView(k, { secrets, snapshot: all }))
          });
        }
        // 母号：slots.used 降序，再按 email
        tree.sort((a, b) => b.slots.used - a.slots.used || cmpEmail(a, b));

        const standalone = all
          .filter((a) => !placed.has(a.id))
          .filter((a) => roleOf(a, all) !== 'master')
          .filter((a) => matched.has(a.id))
          .map((a) => accountView(a, { secrets, snapshot: all }));

        return sendJson(res, 200, {
          ok: true,
          tree,
          standalone,
          stats: storeStats(),
          runtime: runner.stats(),
          jobs: runner.jobList(20)
        });
      }

      return sendJson(res, 200, {
        accounts: listAccounts(filter).map((a) => accountView(a, { secrets })),
        stats: storeStats(),
        runtime: runner.stats(),
        jobs: runner.jobList(20)
      });
    }

    if (method === 'POST' && p === '/api/accounts/import') {
      const body = await readBody(req);
      const dryRun = body.dryRun === true || body.dryRun === '1' || body.dryRun === 'true';
      // 解析 / 校验 / 冲突判定全在 store.js：这里只透传（含 dryRun 选项）
      /* importedBy = 执行导入的登录账号（母号/子号两条路径都记——2026-12-14 用户裁决）。
         dryRun 只算不写，不记导入人。 */
      const result = await importAccounts(body.text, body.defaults || {}, {
        dryRun,
        mastersOnly: body.mastersOnly === true,
        importedBy: dryRun ? '' : req.user.id
      });
      let proxyAssign = null;
      if (!dryRun && result.added > 0) {
        /* 导入成功自动从代理池补齐：不止新号，历史上没分到代理的号也一起补
           （池子没代理时是 no-op，不产生任何副作用） */
        proxyAssign = await autoAssignChecked();
        if (proxyAssign.assigned) {
          logger.ok(`代理池自动分配：${proxyAssign.assigned} 个账号获得代理` +
            (proxyAssign.exhausted.length ? `，${proxyAssign.exhausted.length} 个无可用代理` : ''));
        }
      }
      /* 母号子号容器已废（2026-12-07 用户裁决）：不再为母号建 childrenProfileId 环境。
         仅保留 removedChildren 防回流清理——显式重新导入的子号从名单中移出 */
      if (!dryRun && result.added > 0) {
        const parentIds = [
          ...new Set(
            (result.items || [])
              .filter((i) => i.role === 'child' && i.parentEmail && ['added', 'updated'].includes(i.action))
              .map((i) => idForEmail(i.parentEmail))
          )
        ];
        for (const pid of parentIds) {
          const master = getAccount(pid);
          if (!master) continue;
          if (Array.isArray(master.removedChildren) && master.removedChildren.length) {
            const importedForMaster = (result.items || [])
              .filter((i) => i.role === 'child' && idForEmail(i.parentEmail) === pid && ['added', 'updated'].includes(i.action))
              .map((i) => i.email)
              .filter(Boolean);
            const nextRemoved = master.removedChildren.filter(
              (em) => !importedForMaster.some((imp) => sameGoogleAccount(em, imp))
            );
            if (nextRemoved.length !== master.removedChildren.length) {
              await patchAccount(master.id, { removedChildren: nextRemoved });
            }
          }
        }
      }
      /* 子号入池分配（2026-12-07 池化，用户裁决：导入可选，默认进池）：
         仅对本批新增（action=added）的子号生效——updated 是既有号重新导入，
         存储归属不动（已在母号容器的不会被静默拔走）。分配是异步的：
         超容开新 Roxy 窗要十几秒，不阻塞导入响应；结果走日志+SSE。 */
      /* 惰性入池（2026-12-07 用户裁决）：导入【不分配】池容器——
         容器是"登录会话的家"，没登录就不需要家。导入 20 个不该立刻建 2 窗占 2 代理，
         因为登录+人机检测漏斗可能把它们缩水到 8 个（1 窗就够）。
         分配发生在首次浏览器动作时（runner.ensureSession 无池自动入池兜底），
         容量按活体填充，死号豁免规则保证漏斗收缩后不会虚占窗口。
         childStorage 参数保留兼容但已无意义。 */
      const childStorage = 'pool';
      /* 自动化·导入流水线（config.autoImport，2026-12-14）：本批新增账号自动入队
         「登录→授权反重力→解锁GCP」**批次分阶段链**——chain.batch 同批，runner 等
         整批登录落定才齐推授权、整批授权落定才齐推解锁（撞人工扫码进 /qrc 队列）。
         只对 action=added 生效——updated 是既有号重导凭据，不打扰；
         前端手动选过动作的先入队了，这里 submit 撞 DUPLICATE_JOB 自动跳过。 */
      let autoImportJobs = 0;
      if (!dryRun && result.added > 0 && config.autoImport?.enabled) {
        const scope = config.autoImport.scope || 'all';
        const impBatch = `imp${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
        for (const i of result.items || []) {
          if (i.action !== 'added') continue;
          if (scope === 'children' && i.role !== 'child') continue;
          const acc = getAccount(idForEmail(i.email));
          if (!acc) continue;
          try {
            runner.submit({
              accountId: acc.id, action: 'login',
              params: { chain: { batch: impBatch, steps: ['login', 'agauth', 'gcpunlock'], step: 0 }, auto: true }
            });
            autoImportJobs++;
          } catch { /* 同号已有任务在队——链已由前端选择带着，跳过 */ }
        }
        if (autoImportJobs) logger.info(`导入流水线：${autoImportJobs} 个新号自动入队 批次分阶段链 登录→授权→解锁GCP`);
      }
      // 导入不筛号：用户自证导入的都是活号；运行中撞人机会被 markScreenFromLogin 判死。
      /* 渠道账号导入的号自动归本人（2026-12-14 用户裁决：导入即归属）。
         只作用于本次新增（action=added）；updated 是存量重导，不抢已有归属。 */
      if (!dryRun && req.user.role === 'channel' && result.added > 0) {
        for (const i of result.items || []) {
          if (i.action !== 'added') continue;
          const acc = getAccount(idForEmail(i.email));
          if (acc) await bindAccountToChannelUser(acc.id, req.user.id).catch(() => null);
        }
      }
      return sendJson(res, 200, { ok: true, ...normalizeImportResult(result, dryRun), proxyAssign, childStorage, autoImportJobs });
    }

    /* ---------------- 补充子号资料（家庭成员 → 纳管子号） ----------------
       场景：侦察发现家庭里有 N 个成员但系统没管着。用户按标准格式粘贴凭据，
       这里 upsert 成「本母号的子号 + inviteState=joined」（人家本来就在家庭里，
       不需要再走接受邀请流程）。 */
    const mSupp = p.match(/^\/api\/accounts\/([0-9a-f]+)\/supplement-child$/);
    if (mSupp && method === 'POST') {
      const master = getAccount(mSupp[1]);
      if (!master) return sendJson(res, 404, { ok: false, error: '母号不存在' });
      if (master.role !== 'master') return sendJson(res, 400, { ok: false, error: '目标账号不是母号' });
      const body = await readBody(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return sendJson(res, 400, { ok: false, error: '邮箱格式不对' });
      if (email === String(master.email).toLowerCase()) return sendJson(res, 400, { ok: false, error: '不能把母号自己登记成子号' });
      // 防御：目标是别的母号时拒收——把母号降格成子号几乎一定是误操作
      const existing = getAccount(idForEmail(email));
      if (existing && existing.role === 'master') {
        return sendJson(res, 409, { ok: false, error: `${email} 在系统里是母号，拒绝对它降级。如确有需要请先手动改角色` });
      }
      if (existing && existing.role === 'child' && existing.parentId && existing.parentId !== master.id) {
        return sendJson(res, 409, { ok: false, error: `${email} 已挂在其他母号下（${existing.parentEmail || existing.parentId}）` });
      }
      const line = `${email}----${body.password || ''}----${body.recovery || ''}----${body.totp || ''}`;
      const result = await importAccounts(line, { role: 'child', parentEmail: master.email }, { importedBy: req.user.id });
      const childId = idForEmail(email);
      // 已在家庭组里的成员纳管后就是 joined——不接受邀请流程跟它无关
      await patchAccount(childId, { inviteState: 'joined' });
      if (body.memberName) {
        await patchAccount(childId, { label: `${body.memberName}`.slice(0, 60) });
      }
      if (Array.isArray(master.removedChildren) && master.removedChildren.length) {
        const nextRemoved = master.removedChildren.filter((em) => !sameGoogleAccount(em, email));
        if (nextRemoved.length !== master.removedChildren.length) {
          await patchAccount(master.id, { removedChildren: nextRemoved });
        }
      }
      const created = result.added > 0;
      /* 惰性入池（2026-12-07）：纳管不分配容器，首次浏览器动作时自动入池 */

      logger.ok(`补充子号资料: ${email} → ${master.email} 门下（${created ? '新建' : '更新'}，inviteState=joined）`);
      return sendJson(res, 200, { ok: true, created, updated: !created, accountId: childId, email });
    }

    /* 带体检的自动分配：候选代理先真实链式拨测出口，通了才绑。
       检查缓存在一次运行内共享（一条健康代理绑 N 个号只测一次）；
       死的标记 fail 不再试。池空/全满时 exhausted 非空 → 前端提示用户补代理。 */
    async function autoAssignChecked() {
      const maxPer = Math.max(1, Number(config.proxy?.maxAccountsPerProxy) || 3);
      const upstream = config.proxy?.upstream ? parseProxy(config.proxy.upstream) : null;
      const timeoutMs = Math.min(config.proxyCheckTimeoutMs || 12000, 8000);
      /* 子号不占代理：凡有 parentId 的子号必走母号容器窗（sessionKeyOf →
         container:<parentId>），出口 = 母号代理。自己的 proxy 字段是死重，
         存量的一律解绑回池。无母孤儿子号（会开自己的窗）照常分配。 */
      const all = listAccounts();
      const out = { assigned: 0, exhausted: [], dead: [], checked: 0, reclaimed: 0, maxPerProxy: maxPer };
      const pool0 = listProxies().items;
      /* 子号永不直分代理（2026-12-11 用户裁决）：代理绑在「窗」上——母号/独立号
         一人一绑、池容器一绑，子号跟所在容器走。role=child 的 proxy 字段恒为死重，
         存量一律回收；分配侧全量排除（含未入池/未归属的，反正都会懒入池）。 */
      for (const acc of all) {
        if (!(acc.role === 'child' && acc.proxy)) continue;
        const px = pool0.find((x) => x.url === acc.proxy);
        if (px && (await unassignProxy(px.id, acc.id))) out.reclaimed++;
      }
      const accounts = all.filter((a) => !a.proxy && a.role !== 'child');
      if (!accounts.length) return out;
      const pool = listProxies().items.sort((a, b) => a.addedAt - b.addedAt);
      /* 池容器独占代理对账号侧视为占满（assignedTo 含 pool:<id> 即容器专用，
         账号不再叠加——容器出口独立性是用户裁决的硬约束） */
      const counts = new Map(pool.map((x) => [
        x.id,
        (x.assignedTo || []).some((id) => String(id).startsWith('pool:')) ? maxPer : (x.assignedCount || 0)
      ]));
      const verdict = new Map(); // proxyId -> true/false（本次运行内的体检缓存）
      for (const acc of accounts) {
        let bound = false;
        for (const px of pool) {
          if ((counts.get(px.id) || 0) >= maxPer) continue;
          if (!verdict.has(px.id)) {
            const parsed = parseProxy(px.url);
            const chk = parsed
              ? await checkProxy(parsed, { url: config.proxyCheckUrl, timeoutMs, upstream })
              : { ok: false, error: '无法解析' };
            out.checked++;
            verdict.set(px.id, Boolean(chk.ok));
            await setProxyInfo(px.id, {
              status: chk.ok ? 'ok' : 'fail',
              info: { exitIp: chk.ip || '', ms: chk.ms || 0, error: chk.error || '', checkedAt: Date.now() }
            }).catch(() => {});
            if (!chk.ok) out.dead.push(px.masked);
          }
          if (!verdict.get(px.id)) continue;
          if (await bindProxyToAccount(px.id, acc.id, { maxPerProxy: maxPer })) {
            counts.set(px.id, (counts.get(px.id) || 0) + 1);
            out.assigned++;
            bound = true;
            break;
          }
        }
        if (!bound) out.exhausted.push(acc.email);
      }
      return out;
    }

    /* ---------------- 代理池 ---------------- */
    if (method === 'GET' && p === '/api/proxies') {
      return sendJson(res, 200, { ok: true, ...listProxies() });
    }

    if (method === 'POST' && p === '/api/proxies/import') {
      const body = await readBody(req);
      const result = await importProxies(body.text || '');
      /* 代理进池后立刻触发一次补齐：之前因池空保持直连的账号现在能拿到代理 */
      let autoAssign = null;
      if (result.added > 0) {
        autoAssign = await autoAssignChecked();
      }
      return sendJson(res, 200, { ok: true, ...result, autoAssign, ...listProxies() });
    }

    if (method === 'POST' && p === '/api/proxies/delete') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '缺少 ids' });
      const n = await removeProxyIds(ids);
      return sendJson(res, 200, { ok: true, removed: n, ...listProxies() });
    }

    if (method === 'POST' && p === '/api/proxies/unassign') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '缺少 ids' });
      let n = 0;
      for (const id of ids) if (await unassignProxy(id)) n++;
      return sendJson(res, 200, { ok: true, unassigned: n, ...listProxies() });
    }

    if (method === 'POST' && p === '/api/proxies/assign') {
      const result = await autoAssignChecked();
      return sendJson(res, 200, { ok: true, ...result, pool: listProxies() });
    }

    /* 批量体检：5 路并发，逐条落盘 status/info；ids 缺省 = 全池 */
    if (method === 'POST' && p === '/api/proxies/check') {
      const body = await readBody(req).catch(() => ({}));
      const all = listProxies().items;
      const ids = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids) : null;
      const targets = all.filter((x) => !ids || ids.has(x.id));
      if (!targets.length) return sendJson(res, 400, { ok: false, error: '没有可检测的代理' });
      const results = [];
      const queue = [...targets];
      const worker = async () => {
        for (;;) {
          const px = queue.shift();
          if (!px) return;
          const parsed = parseProxy(px.url);
          if (!parsed) {
            const info = { ok: false, error: '代理串无法解析', checkedAt: Date.now() };
            await setProxyInfo(px.id, { status: 'fail', info });
            results.push({ id: px.id, ...info });
            continue;
          }
          const upstream = config.proxy?.upstream ? parseProxy(config.proxy.upstream) : null;
          const geo = await checkProxyGeo(parsed, { timeoutMs: config.proxyCheckTimeoutMs, upstream }).catch((e) => ({ error: e.message }));
          const chk = await checkProxy(parsed, { url: config.proxyCheckUrl, timeoutMs: config.proxyCheckTimeoutMs, upstream }).catch((e) => ({ ok: false, error: e.message }));
          const info = {
            ok: Boolean(chk.ok),
            exitIp: chk.ip || geo.ip || '',
            country: geo.country || '',
            timezone: geo.timezone || '',
            ms: chk.ms || 0,
            error: chk.error || geo.error || '',
            checkedAt: Date.now()
          };
          await setProxyInfo(px.id, { status: info.ok ? 'ok' : 'fail', info });
          /* 已分配的代理体检结果同步到账号 proxyInfo，面板账号行直接受益 */
          if (px.assignedTo) {
            await patchAccount(px.assignedTo, { proxyInfo: info, proxyCountry: info.country || undefined }).catch(() => {});
          }
          results.push({ id: px.id, ...info });
        }
      };
      await Promise.all(Array.from({ length: Math.min(5, targets.length) }, worker));
      const okCount = results.filter((r) => r.ok).length;
      return sendJson(res, 200, { ok: true, checked: results.length, alive: okCount, dead: results.length - okCount, results, ...listProxies() });
    }

    /* 真删除连带清窗（2026-12-14 用户裁决）：母号/独立号删号前先停会话+删 Roxy 环境
       （个人窗+旧子号容器）+清本地 profile——子号永不走这步（池窗共享不可动）。
       删窗失败不阻断记录删除：窗口孤儿比记录滞留好，错误透出给调用方。 */
    async function purgeEnvsBeforeDelete(ids) {
      const summary = { stopped: 0, deletedWindows: 0, errors: [] };
      for (const id of ids) {
        const acc = getAccount(id);
        if (!acc || acc.role === 'child') continue;
        try {
          const r = await destroyAccountEnvs(acc);
          summary.stopped += r.stopped;
          summary.deletedWindows += r.deleted.length;
          summary.errors.push(...r.errors.map((x) => `${acc.email}: ${x}`));
        } catch (e) {
          summary.errors.push(`${acc.email}: ${String(e?.message || e).slice(0, 140)}`);
        }
      }
      return summary;
    }

    if (method === 'POST' && p === '/api/accounts/delete') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids : [body.id].filter(Boolean);
      /* soft=假删除（2026-12-14 用户裁决）：标 deleted 藏出列表，不碰窗口/会话；
         缺省仍走 removeAccounts 真删（记录+代理+会话全清） */
      if (body.soft === true || body.soft === '1' || body.soft === 'true') {
        const r = await softRemoveAccounts(ids);
        return sendJson(res, 200, { ok: true, removed: r.removed, soft: true });
      }
      const envs = await purgeEnvsBeforeDelete(ids);
      const n = await removeAccounts(ids);
      return sendJson(res, 200, { ok: true, removed: n, envs });
    }

    // 软删恢复：清 deleted 标记回列表（记录一直在库里，仅被 listAccounts 滤掉）
    if (method === 'POST' && p === '/api/accounts/restore') {
      const body = await readBody(req).catch(() => ({}));
      const ids = Array.isArray(body.ids) ? body.ids : [body.id].filter(Boolean);
      const r = await restoreAccounts(ids);
      return sendJson(res, 200, { ok: true, ...r });
    }

    /* 外部使用标记：on=true 抽走（导出交付用），on=false 拉回系统视野。
       纯标记不碰窗口/会话/代理/池归属；listAccounts 默认过滤 external。 */
    if (method === 'POST' && p === '/api/accounts/external') {
      const body = await readBody(req).catch(() => ({}));
      const ids = Array.isArray(body.ids) ? body.ids.map(String) : [body.id].filter(Boolean).map(String);
      if (!ids.length) return sendJson(res, 400, { ok: false, error: 'ids 为空' });
      const on = body.on !== false;
      const r = await markAccountsExternal(ids, { on, by: String(body.by || 'manual') });
      runner.emit('accounts', listAccounts());
      logger.info(`${on ? '标记外部使用' : '移出外部标记'}：${r.marked} 个账号`);
      return sendJson(res, 200, { ok: true, ...r });
    }

    /* ---------------- 移除子号（从子号列表及系统删除，并写入母号防容器回流名单） ---------------- */
    if (method === 'POST' && p === '/api/accounts/remove-children') {
      const body = await readBody(req).catch(() => ({}));
      const rawIds = Array.isArray(body.ids) ? body.ids : [body.id].filter(Boolean);
      const ids = [...new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean))];
      if (!ids.length) {
        return sendJson(res, 400, { ok: false, error: '请先勾选要移除的子号（不会默认移除全部子号）' });
      }
      const targetChildren = [];
      for (const id of ids) {
        const acc = getAccount(id);
        if (!acc) continue;
        if (acc.role === 'master') {
          return sendJson(res, 400, { ok: false, error: `不能通过「移除子号」删除母号（${acc.email}）` });
        }
        targetChildren.push(acc);
      }
      if (!targetChildren.length) {
        return sendJson(res, 404, { ok: false, error: '未找到要移除的子号' });
      }

      const byMaster = new Map();
      for (const child of targetChildren) {
        runner.cancel(child.id);
        if (child.parentId) {
          if (!byMaster.has(child.parentId)) byMaster.set(child.parentId, []);
          byMaster.get(child.parentId).push(String(child.email || '').trim().toLowerCase());
        }
      }

      for (const [masterId, emails] of byMaster.entries()) {
        const master = getAccount(masterId);
        if (!master) continue;
        const prevRemoved = Array.isArray(master.removedChildren) ? master.removedChildren : [];
        const mergedRemoved = [...prevRemoved];
        for (const em of emails) {
          if (em && !mergedRemoved.some((x) => sameGoogleAccount(x, em))) {
            mergedRemoved.unshift(em);
          }
        }
        const nextJar = Array.isArray(master.containerJar)
          ? master.containerJar.filter((em) => !emails.some((rm) => sameGoogleAccount(em, rm)))
          : [];
        await patchAccount(master.id, {
          removedChildren: mergedRemoved.slice(0, 200),
          containerJar: nextJar
        });
        await addHistory(master.id, {
          action: 'remove-children',
          ok: true,
          detail: `移除子号 ${emails.length} 个: ${emails.join(', ')}`.slice(0, 260)
        });
      }

      const removedIds = targetChildren.map((c) => c.id);
      const removed = await removeAccounts(removedIds);
      runner.emit('accounts', listAccounts());
      logger.info(`移除子号：已移除 ${removed} 个子号（${targetChildren.map((c) => c.email).join(', ')}）`);
      return sendJson(res, 200, { ok: true, removed, ids: removedIds });
    }

    /* ---------------- 手动指定 / 解除账号死号 ---------------- */
    if (method === 'POST' && p === '/api/accounts/mark-dead') {
      const body = await readBody(req).catch(() => ({}));
      const rawIds = Array.isArray(body.ids) ? body.ids : [body.id].filter(Boolean);
      const ids = [...new Set(rawIds.map((x) => String(x || '').trim()).filter(Boolean))];
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '请先选择要标记的账号' });
      const dead = body.dead !== false;
      const customReason = String(body.reason || '').trim().slice(0, 120);
      const updatedIds = [];
      for (const id of ids) {
        const acc = getAccount(id);
        if (!acc) continue;
        if (dead) {
          runner.cancel(acc.id);
          const detail = customReason ? `手动标记死号：${customReason}` : '手动标记死号';
          /* screenReason（2026-12-07）：'captcha'=跳人机实证标记（扫描可自动复活）；
             缺省 'manual'=人工裁决（永不自动救）——语义分野在 reconcileContainerSessions */
          const screenReason = body.screenReason === 'captcha' ? 'captcha' : 'manual';
          await patchAccount(acc.id, {
            status: 'dead',
            statusDetail: detail,
            lastCheckAt: Date.now(),
            screen: {
              ...(acc.screen || {}),
              state: 'dead',
              reason: screenReason,
              detail,
              checkedAt: Date.now()
            }
          });
          await addHistory(acc.id, { action: 'mark-dead', ok: true, detail });
        } else {
          const nextStatus = acc.lastLoginAt ? 'logged_in' : 'pending';
          const detail = '手动解除死号标记';
          const nextScreen =
            acc.screen?.state === 'dead'
              ? { ...acc.screen, state: 'unknown', reason: '', detail, checkedAt: Date.now() }
              : acc.screen || null;
          await patchAccount(acc.id, {
            status: nextStatus,
            statusDetail: detail,
            lastCheckAt: Date.now(),
            screen: nextScreen
          });
          await addHistory(acc.id, { action: 'unmark-dead', ok: true, detail });
        }
        updatedIds.push(acc.id);
      }
      if (!updatedIds.length) return sendJson(res, 404, { ok: false, error: '未找到目标账号' });
      runner.emit('accounts', listAccounts());
      logger.info(`${dead ? '手动标记死号' : '手动解除死号'}：${updatedIds.length} 个账号`);
      return sendJson(res, 200, { ok: true, dead, updated: updatedIds.length, ids: updatedIds });
    }

    /* ---------------- 批量编辑：角色 / 分组 / 标签 ---------------- */
    // 单条失败不影响其它，失败原因进 errors；dryRun 只算不写。
    /* ---------------- 子号池容器集群（2026-12-07 池化） ---------------- */
    if (method === 'GET' && p === '/api/pool') {
      const { poolView } = await import('./pool.js');
      return sendJson(res, 200, { ok: true, containers: poolView() });
    }

    /* 手动入池：勾选的子号分配池槽位（幂等，超容自动开新窗）。
       用途：存量子号迁移 / 独立号入池 / 分配失败重试。 */
    if (method === 'POST' && p === '/api/pool/assign') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '缺少 ids' });
      const { assignChildrenToPool } = await import('./pool.js');
      // 同步执行——建窗慢但结果要回执；前端配 loading 提示
      const results = await assignChildrenToPool(ids);
      const okCount = results.filter((x) => x.ok).length;
      return sendJson(res, 200, {
        ok: okCount > 0,
        count: okCount,
        total: results.length,
        results: results.map((x) => ({
          id: x.id,
          ok: x.ok,
          poolName: x.poolName || '',
          detail: x.detail || ''
        }))
      });
    }

    /* 出池：清除子号的 poolContainerId（回落母号容器/独立窗旧模型）。不动会话本身。 */
    if (method === 'POST' && p === '/api/pool/unassign') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '缺少 ids' });
      let count = 0;
      for (const id of ids) {
        const acc = getAccount(id);
        if (acc?.poolContainerId) {
          await patchAccount(id, { poolContainerId: '' });
          count++;
        }
      }
      return sendJson(res, 200, { ok: true, count });
    }

    if (method === 'POST' && p === '/api/accounts/batch-edit') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '缺少 ids' });
      const dryRun = body.dryRun === true;
      const set = body.set && typeof body.set === 'object' ? body.set : {};
      const addTags = Array.isArray(body.addTags) ? body.addTags : [];
      const removeTags = Array.isArray(body.removeTags) ? body.removeTags : [];
      const roleIn = set.role ? String(set.role).trim().toLowerCase() : '';
      if (roleIn && !['master', 'child', 'standalone'].includes(roleIn)) {
        return sendJson(res, 400, { ok: false, error: "role 只能是 'master' | 'child' | 'standalone'" });
      }
      let parentId = '';
      if (set.parentEmail) {
        const pe = String(set.parentEmail).trim().toLowerCase();
        const parent = listAccounts().find((x) => String(x.email || '').toLowerCase() === pe);
        if (!parent) return sendJson(res, 400, { ok: false, error: `找不到母号 ${pe}` });
        parentId = parent.id;
      }
      const errors = [];
      const preview = [];
      let updated = 0;
      for (const id of ids) {
        const acc = getAccount(id);
        if (!acc) {
          errors.push({ id, error: '账号不存在' });
          continue;
        }
        const patch = {};
        for (const k of ['role', 'groupKey', 'label', 'timezone', 'locale']) {
          if (k in set) patch[k] = set[k];
        }
        if ('parentEmail' in set) patch.parentId = parentId;
        /* 不关联子号合法（2026-12-07 用户裁决）：role=child 无母号不再报错 */

        if (roleIn === 'master' || roleIn === 'standalone') {
          patch.parentId = '';
          patch.parentEmail = '';
        }
        if (roleIn === 'master') patch.capacity = Number(config.family?.perAccountInviteLimit ?? 5);
        else if (roleIn) patch.capacity = 0;
        if ('groupKey' in patch) patch.groupKey = String(patch.groupKey || '').trim().slice(0, 40);
        if (addTags.length || removeTags.length) {
          const tset = new Set((Array.isArray(acc.tags) ? acc.tags : []).map((t) => String(t)));
          for (const t of addTags) {
            const v = String(t || '').trim();
            if (v) tset.add(v);
          }
          for (const t of removeTags) tset.delete(String(t || '').trim());
          patch.tags = [...tset];
        }
        if (!Object.keys(patch).length) {
          preview.push({ id, email: acc.email, patch });
          continue;
        }
        if (dryRun) {
          preview.push({ id, email: acc.email, patch });
          updated += 1;
          continue;
        }
        try {
          await patchAccount(id, patch);
          updated += 1;
        } catch (e) {
          errors.push({ id, error: e.message });
        }
      }
      if (!dryRun) logger.info(`批量编辑：${updated} 成功 / ${errors.length} 失败`);
      return sendJson(res, 200, { ok: true, updated, errors, ...(dryRun ? { preview } : {}) });
    }

    if (method === 'GET' && p === '/api/export') {
      const secrets = url.searchParams.get('secrets') === '1';
      const rows = listAccounts().map((a) => {
        const v = accountView(a, { secrets });
        return {
          email: a.email,
          password: secrets ? a.password : undefined,
          totp: secrets ? a.totp : undefined,
          proxy: a.proxy,
          status: a.status,
          statusDetail: a.statusDetail,
          lastLoginAt: a.lastLoginAt ? new Date(a.lastLoginAt).toISOString() : '',
          lastCheckAt: a.lastCheckAt ? new Date(a.lastCheckAt).toISOString() : '',
          stats: a.stats,
          fingerprint: v.fingerprint
        };
      });
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="accounts-${Date.now()}.json"`
      });
      return res.end(JSON.stringify(rows, null, 2));
    }

    /* ---------------- 文本格式导出（email----password----recovery----totp） ---------------- */
    if (method === 'GET' && p === '/api/export-text') {
      const scope = String(url.searchParams.get('scope') || 'all');
      const filter = {};
      /* ids 选中导出（2026-12-08 用户裁决）：勾选优先于 scope——
         列表选中的账号就是要导出的集合，不再走范围语义 */
      const idsParam = String(url.searchParams.get('ids') || '').trim();
      if (idsParam) {
        filter.ids = idsParam.split(',').map((x) => x.trim()).filter(Boolean);
      } else if (scope === 'masters') filter.role = 'master';
      else if (scope === 'children') filter.role = 'child';
      else if (scope === 'standalone') filter.role = 'standalone';
      else if (scope === 'by_parent') {
        const parentId = String(url.searchParams.get('parent') || '');
        if (!parentId) return sendJson(res, 400, { ok: false, error: 'by_parent 需要 parent 参数' });
        filter.parentId = parentId;
      }
      // 文本导出天然要带密文字段（这是它的用途），与 /api/export?secrets=1 同级
      // 第五段 RT（2026-12-08 用户裁决）：授权过的号反重力 refreshToken 追加在结尾，
      // 未授权输出 null——与空字段惯例一致，五段定长解析稳定
      const f = (v) => (v ? String(v) : 'null');
      const rows = listAccounts(filter);
      const lines = rows.map(
        (a) => `${a.email}----${f(a.password)}----${f(a.recovery)}----${f(a.totp)}----${f(a.agy?.refreshToken)}`
      );
      /* ids 透给前端「导出并标记外部」两步调用：先取文本再 POST /external {ids} */
      return sendJson(res, 200, { ok: true, text: lines.join('\n'), count: lines.length, ids: rows.map((a) => a.id) });
    }

    /* QR 状态端点：独立扫码页轮询；返回截图 mtime、已换新次数、shell/requestProbe 终态 */
    const mQrStatus = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr-status$/);
    if (mQrStatus && method === 'GET') {
      const acc = getAccount(mQrStatus[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      const qrFile = `${process.cwd()}/data/qr/${acc.id}.png`;
      let hasQr = fs.existsSync(qrFile);
      let mtime = 0;
      try { mtime = hasQr ? fs.statSync(qrFile).mtimeMs : 0; } catch { mtime = 0; }
      let sh = acc.agy?.shell || {};
      /* 兜底清旧态：服务重启后 runner 已不在跑，但 DB/截图仍停在 manual_qr/manual_checking；
         页面若只按旧 mtime 转圈，会永远卡「换新中/复核中」。 */
      if (['manual_qr', 'manual_checking', 'unlocking'].includes(sh.state)) {
        const hasQrJob = runner.jobList(1000).some((j) =>
          j.accountId === acc.id && ['queued', 'running'].includes(j.state) && ['gcpunlock', 'shellunlock'].includes(j.action)
        );
        const stale = !mtime || Date.now() - mtime > QR_REFRESH_INTERVAL_MS + 5000;
        if (!hasQrJob && stale) {
          const detail = 'QR 已过期且后台任务已结束，自动标记失败';
          const prev = acc.agy || {};
          sh = { state: 'qr_failed', detail, checkedAt: Date.now(), source: 'auto' };
          await patchAccount(acc.id, { agy: { ...prev, shell: sh } });
          await addHistory(acc.id, { action: 'shellunlock', ok: false, detail });
          fs.unlink(qrFile, () => {});
          hasQr = false;
          mtime = 0;
        }
      }
      const reqProbe = acc.agy?.requestProbe || {};
      /* 认领归属：会话 owner 就是登录账号 id（2026-12-14 改制，不再读 ?owner=） */
      const me = req.user.id;
      const claim = qrClaimLive(acc.id);
      return sendJson(res, 200, {
        ok: true,
        email: acc.email,
        state: sh.state || '',
        detail: sh.detail || '',
        checkedAt: sh.checkedAt || 0,
        refresh: Number(sh.refresh || 0),
        refreshLimit: QR_REFRESH_LIMIT,
        refreshRequested: Boolean(sh.refreshRequested),
        hasQr: hasQr && mtime > 0,
        mtime,
        qrUrl: sh.qrUrl || '',
        claimed: Boolean(claim),
        claimedByMe: Boolean(claim && claim.owner === me),
        claimedBy: claim ? claim.owner : '',
        claimAgoMs: claim ? Date.now() - claim.at : 0,
        requestProbe: {
          ok: reqProbe.ok === true,
          status: reqProbe.status || 0,
          error: reqProbe.error || reqProbe.detail || '',
          checkedAt: reqProbe.checkedAt || 0
        }
      });
    }

    /* 待扫码 QR 队列：runner 产码即推（qrQueue）+ DB 兜底扫 manual_qr（重启后内存队列丢失）。
       /qrs 扫码台轮询这里；`?cid=<渠道key>` 时**整页收窄到该渠道**：
       队列卡片 / 扫码记录 / 待解锁账号三者都只显示「未绑定或已绑定本渠道」的账号。 */
    if (method === 'GET' && p === '/api/qr-queue') {
      /* 2026-12-14 改制：作用域由**登录账号**决定，不再信任 URL 参数。
         owner = 当前登录账号 id（扫码归属/认领人一律以会话为准）；
         渠道角色 → 只看「未绑定或已绑定本人」的号；超管/管理员 → 全量。
         例外（2026-12-14 用户裁决）：超管/管理员带 `?cid=<渠道账号id>` = 以该渠道身份看这份数据
         （渠道页点渠道 ID → /qrs?cid=…，管理员看到的与该渠道本人登录后看到的完全一致）。 */
      const channelUser = viewAsChannel(req, url);
      /* 生效身份：cid 视图下按该渠道记账（谁扫的算渠道的），渠道本人登录也是自己 */
      const me = channelUser ? channelUser.id : req.user.id;
      const accounts = listAccounts().filter(a => a.role !== 'master' && channelUserCanSeeAccount(a, channelUser));
      const visibleIds = new Set(accounts.map(a => a.id));
      const seen = new Set();
      const items = [];
      const pushItem = (accountId, at, email, sh) => {
        if (!visibleIds.has(accountId) || seen.has(accountId)) return;
        seen.add(accountId);
        const qrFile = `${process.cwd()}/data/qr/${accountId}.png`;
        let mtime = 0;
        try { mtime = fs.statSync(qrFile).mtimeMs; } catch { /* 无图 */ }
        const claim = qrClaimLive(accountId);
        /* 账号级解锁态透出：扫码过了≠解锁完成（API 探测仍 403 就再发码）——
           卡片上直接给原因，别让「通过还挂码」读成矛盾 */
        const accRow = getAccount(accountId);
        const un = accRow?.agy?.unlock || {};
        const rp = accRow?.agy?.requestProbe || {};
        items.push({
          id: accountId,
          email,
          at: Number(at || 0),
          state: sh.state || '',
          refresh: Number(sh.refresh || 0),
          refreshLimit: QR_REFRESH_LIMIT,
          hasQr: mtime > 0,
          mtime,
          qrUrl: sh.qrUrl || '',
          detail: sh.detail || '',
          unlockState: un.state || '',
          reqErr: rp.ok === true ? '' : String(rp.error || rp.detail || '').slice(0, 80),
          refreshRequested: Boolean(sh.refreshRequested),
          claimed: Boolean(claim),
          claimedByMe: Boolean(claim && claim.owner === me),
          claimedBy: claim ? claim.owner : '',
          claimAgoMs: claim ? Date.now() - claim.at : 0,
          channelUserId: accRow?.channelUserId || ''
        });
      };
      for (const e of runner.qrQueueList()) pushItem(e.accountId, e.at, e.email, e.shell);
      for (const a of accounts) {
        const sh = a.agy?.shell || {};
        if (['manual_qr', 'manual_checking', 'unlocking'].includes(sh.state)) {
          /* 收养迁移期在飞码：老进程产码→新代码重启后 db 无 session，
             补一条让 claim/resolve 端点有账可认（幂等，有则不动） */
          await qrSessionEnsure(a).catch(() => {});
          pushItem(a.id, sh.checkedAt || 0, a.email, sh);
        }
      }
      items.sort((a, b) => a.at - b.at);
      /* 待解锁候选：有 RT、未解锁、未死号、不在扫码队列的号——扫码台页面直接拉起。 */
      const busyIds = new Set(
        runner.jobList(500)
          .filter((j) => ['queued', 'running'].includes(j.state) && ['gcpunlock', 'shellunlock'].includes(j.action))
          .map((j) => j.accountId)
      );
      const candidates = [];
      for (const a of accounts) {
        const agy = a.agy || {};
        const sh = agy.shell || {};
        /* 扫码队列候选（2026-12-11 用户裁决）：仅 已授权（有 RT）且未解锁 GCP 的号——
           未授权号先回控制台跑授权，队列页不显示。 */
        if (!agy.refreshToken) continue;
        if (agy.unlock?.state === 'unlocked' || agy.requestProbe?.ok === true) continue;
        if (a.screen?.state === 'dead' || a.status === 'dead') continue;
        if (seen.has(a.id)) continue;
        candidates.push({
          id: a.id,
          email: a.email,
          unlock: agy.unlock?.state || '',
          shellState: sh.state || '',
          authorized: Boolean(agy.refreshToken),
          probeError: agy.requestProbe?.error || agy.requestProbe?.detail || '',
          busy: busyIds.has(a.id),
          channelUserId: a.channelUserId || ''
        });
      }
      candidates.sort((a, b) => String(a.email).localeCompare(String(b.email)));
      /* 身份扫码统计（counts 按账号 id 累计）+ sessions=扫码会话流水。
         渠道角色：记录跟账号走——账号已归本人 → 全部记录可见；未绑定账号 → 只看本人扫的。 */
      const qs = qrStatsSnapshot();
      let viewSessions = qrSessionList(Infinity).filter(s => visibleIds.has(s.accountId)).slice(0, 40);
      let stats = qs.counts;
      let channel = null;
      if (channelUser) {
        const stat = channelUserStats()[me] || {};
        channel = { id: me, email: channelUser.email, total: stat.total || 0, today: stat.today || 0, accounts: stat.accounts || 0 };
        viewSessions = qrSessionList(Infinity)
          .filter((s) => {
            const acc = getAccount(s.accountId);
            return acc && acc.role !== 'master' && channelUserSessionVisible(s, acc, channelUser);
          })
          .slice(0, 40);
        stats = { [me]: channel.total };
      }
      return sendJson(res, 200, {
        ok: true, items, serverTime: Date.now(), candidates,
        stats, sessions: viewSessions, channel,
        /* 页面据此显示视图标识：scope = 当前收窄到的渠道 id（null = 全量）
           viewAs = 超管/管理员借 cid 代看（页面给「看全部渠道」入口） */
        scope: channelUser ? me : null,
        viewAs: channelUser && req.user.role !== 'channel' ? me : null,
        me: { id: req.user.id, email: req.user.email, role: req.user.role }
      });
    }

    /* 认领/释放：manual_qr 中才允许；他人持有且未过期 → 409。
       owner = 当前登录账号 id（2026-12-14 改制：不再信任 body.owner / localStorage）。 */
    const mQrClaim = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr-claim$/);
    if (mQrClaim && method === 'POST') {
      const acc = getAccount(mQrClaim[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      /* cid 视图下按该渠道的身份与可见性判定（管理员代看/代操作，与渠道本人完全一致） */
      const actor = actingUser(req, url);
      if (!channelUserCanSeeAccount(acc, actor.role === 'channel' ? actor : null)) {
        return sendJson(res, 403, { ok: false, error: '该账号不属于你' });
      }
      if ((acc.agy?.shell?.state || '') !== 'manual_qr') {
        return sendJson(res, 409, { ok: false, error: '当前不在待扫码状态' });
      }
      const owner = actor.id;
      const cr = await qrSessionClaim(acc.id, owner, { leaseMs: QR_CLAIM_MS });
      if (!cr.ok) {
        return sendJson(res, 409, { ok: false, error: cr.error, claimedBy: cr.claimedBy || '', claimAgoMs: cr.claimAgoMs || 0 });
      }
      /* 认领者身份落库（shell.scanOwner）——markShellState 换新 QR 时靠它续写；
         权威归属在 session.owner（重启不丢、按码记账） */
      const prev = acc.agy || {};
      const sh = prev.shell || {};
      if (sh.state === 'manual_qr' && sh.scanOwner !== owner) {
        await patchAccount(acc.id, { agy: { ...prev, shell: { ...sh, scanOwner: owner } } });
      }
      /* 操作即绑定（2026-12-14 用户裁决）：渠道账号认领二维码 → 该号记到渠道名下。
         已绑其它渠道的号不会被抢（先到先得）；未绑定账号谁先认领归谁。 */
      const bound = await bindAccountToChannelUser(acc.id, owner).catch(() => null);
      return sendJson(res, 200, { ok: true, owner, leaseMs: QR_CLAIM_MS, channelUserId: bound?.channelUserId || '' });
    }
    const mQrRelease = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr-release$/);
    if (mQrRelease && method === 'POST') {
      const acc = getAccount(mQrRelease[1]);
      const owner = actingUser(req, url).id;
      const rel = await qrSessionRelease(mQrRelease[1], owner);
      if (rel.ok && acc) {
        const prev = acc.agy || {};
        const sh = prev.shell || {};
        if (sh.scanOwner === owner) {
          await patchAccount(acc.id, { agy: { ...prev, shell: { ...sh, scanOwner: '' } } });
        }
      }
      return sendJson(res, 200, { ok: true });
    }

    /* 扫码台：聚合全部待扫码 QR 的队列页。轮询 /api/qr-queue，卡片内可确认/换新/终止。
       /qrc 为别名。2026-12-14 改制：身份/渠道并入登录账号，页面不再有身份徽章切换，
       作用域由服务端按登录账号决定（/qrc 与 /qrs 等价）。 */
    if (method === 'GET' && (p === '/qrs' || p === '/qrc' || /^\/qrc(\/[A-Za-z0-9]+)?$/.test(p))) {
      const me = req.user;
      const meJson = JSON.stringify({ id: me.id, email: me.email, role: me.role, roleLabel: ROLE_LABEL[me.role] || me.role }).replace(/</g, '\\u003c');
      /* cid 视图（2026-12-14 用户裁决）：超管/管理员用 ?cid=<渠道账号id> 打开
         「该渠道本人登录后看到的页面」。页面按这个身份渲染并透传 cid 给所有 API。 */
      const cidView = me.role === 'channel' ? '' : String(new URL(req.url, 'http://x').searchParams.get('cid') || '').trim();
      const cidUser = cidView ? getUser(cidView) : null;
      const cidOk = Boolean(cidUser && cidUser.role === 'channel');
      const cidJson = JSON.stringify(cidOk ? cidView : '').replace(/</g, '\\u003c');
      const cidEmailJson = JSON.stringify(cidOk ? cidUser.email || '' : '').replace(/</g, '\\u003c');
      const cidBadJson = JSON.stringify(Boolean(cidView) && !cidOk).replace(/</g, '\\u003c');
      const backLink = can(me, 'console')
        ? '<a href="/" style="margin-left:auto;color:#58a6ff;font-size:13px;text-decoration:none">← 返回控制台</a>'
        : '<a href="/api/auth/logout" id="logout" style="margin-left:auto;color:#8b949e;font-size:13px;text-decoration:none">退出登录</a>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>扫码队列 · foogle</title>
<body style="margin:0;background:#0d1117;color:#e6edf3;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif">
<div style="max-width:1440px;margin:0 auto;padding:20px">
<div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
<h2 style="margin:0;font-size:20px">📱 待扫码队列</h2>
<span id="scope" style="display:none;padding:2px 10px;border-radius:11px;font-size:12px;background:rgba(88,166,255,.14);color:#58a6ff;border:1px solid rgba(88,166,255,.4)"></span>
<span id="cnt" style="color:#8b949e;font-size:13px"></span>
<button onclick="poll()" style="padding:4px 12px;border:1px solid #30363d;background:transparent;color:#8b949e;border-radius:6px;cursor:pointer;font-size:12px">↻ 刷新</button>
${QR_IMPORT_ENABLED ? '<button id="impBtn" onclick="openImport()" style="padding:4px 12px;border:1px solid rgba(88,166,255,.4);background:rgba(88,166,255,.12);color:#58a6ff;border-radius:6px;cursor:pointer;font-size:12px">＋ 导入账号</button>' : ''}
<span id="who" style="display:flex;gap:6px;align-items:center"></span>
${backLink}
</div>
${QR_IMPORT_ENABLED ? `<!-- 导入账号（渠道角色唯一的控制台动作：导入即归本渠道） -->
<div id="impBox" style="display:none;margin-top:14px;background:#161b22;border:1px solid #30363d;border-radius:10px;padding:14px">
  <div style="font-size:13px;color:#8b949e;margin-bottom:8px">每行一个账号，格式：<code style="color:#e6edf3">email----password----recovery----totp</code>（后三段可空）。导入的账号自动归到你名下。</div>
  <textarea id="impText" spellcheck="false" style="width:100%;min-height:120px;box-sizing:border-box;background:#0d1117;color:#e6edf3;border:1px solid #30363d;border-radius:8px;padding:10px;font-family:ui-monospace,monospace;font-size:12.5px" placeholder="user1@gmail.com----pass----null----JBSWY3DPEHPK3PXP"></textarea>
  <div style="display:flex;gap:8px;align-items:center;margin-top:10px">
    <button onclick="submitImport(this)" style="padding:7px 16px;border:1px solid rgba(63,185,80,.45);background:rgba(63,185,80,.14);color:#3fb950;border-radius:6px;cursor:pointer;font-size:12.5px;font-weight:600">导入</button>
    <button onclick="document.getElementById('impBox').style.display='none'" style="padding:7px 14px;border:1px solid #30363d;background:transparent;color:#8b949e;border-radius:6px;cursor:pointer;font-size:12.5px">取消</button>
    <span id="impMsg" style="font-size:12.5px;color:#8b949e"></span>
  </div>
</div>` : ''}
<div id="empty" style="display:none;color:#8b949e;padding:48px 0;text-align:center">暂无待扫码的 QR —— 点「↻ 刷新」查看最新队列</div>
<div id="grid" style="display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:14px;margin-top:16px"></div>
${qrReportHtml}
<div style="display:flex;align-items:center;gap:12px;margin-top:34px;border-top:1px solid #21262d;padding-top:18px">
<h3 style="margin:0;font-size:15px;color:#8b949e">待解锁账号 <span id="acnt" style="font-weight:400"></span></h3>
<button id="unlockAllBtn" onclick="unlockAll(this)" style="margin-left:auto;padding:6px 14px;border:1px solid rgba(88,166,255,.4);background:rgba(88,166,255,.12);color:#58a6ff;border-radius:6px;cursor:pointer;font-size:12px">⚡ 全部解锁</button>
</div>
<div id="accs" style="margin-top:10px"></div>
</div>
<style>@keyframes qspin{to{transform:rotate(360deg)}}</style>
<script>
var focus=new URLSearchParams(location.search).get('focus')||location.hash.slice(1);
var serverNow=0,localAt=0;
/* 当前登录账号（2026-12-14 用户裁决：身份/渠道并入账号体系，owner 一律取服务端会话，
   页面不再有身份徽章可切换，也不读写 localStorage.foogle_qr_owner）。 */
var ME=${meJson};
/* cid 视图（2026-12-14 用户裁决）：管理员点渠道 ID 打开的就是「该渠道本人看到的页面」。
   CID 非空时页面按该渠道身份渲染（徽章/作用域/计数），且所有 API 请求都带上 ?cid=——
   服务端据此按渠道作用域取数、代该渠道记账。 */
var CID=${cidJson}, CID_EMAIL=${cidEmailJson}, CID_BAD=${cidBadJson};
var owner=CID||ME.id;
var statsMap={};
function chLabel(){return CID?CID_EMAIL:ME.email;}
function withCid(u){if(!CID)return u;return u+(u.indexOf('?')<0?'?':'&')+'cid='+encodeURIComponent(CID);}
function renderOwner(){
  var w=document.getElementById('who');if(!w)return;w.innerHTML='';
  var n=Number(statsMap[owner]||0);
  var badge=CID?'渠道':(ME.role==='channel'?'渠道':(ME.role==='super'?'超级管理员':'管理员'));
  var name=CID?CID_EMAIL:ME.email;
  w.appendChild(h('span','padding:2px 12px;border-radius:11px;font-size:12px;border:1px solid #58a6ff;color:#58a6ff;background:rgba(88,166,255,.12)',name+' · '+badge+(n>0?' <b style="font-weight:700">'+n+'</b>':'')));
}
function scopeOf(){return CID||(ME.role==='channel'?ME.id:'');}
if(ME.role==='channel'){
  var lk=document.getElementById('logout');if(lk)lk.onclick=function(e){e.preventDefault();fetch('/api/auth/logout',{method:'POST'}).then(function(){location.href='/login';});};
}
var mine=new Set(); /* 我认领中的 accountId：静默续租防 lease 过期 */
function h(t,s,x){var e=document.createElement(t);if(s)e.style.cssText=s;if(x!=null)e.innerHTML=x;return e;}
${QR_IMPORT_ENABLED ? `/* 导入账号（2026-12-14 用户裁决：渠道角色只有扫码 + 导入两项权限）。
   导入成功后服务端按登录账号自动归属，这里只负责提交与反馈。
   QR_IMPORT_ENABLED=false 时按钮、粘贴框与本段一起不渲染（入口整体关闭）。 */
function openImport(){
  var box=document.getElementById('impBox');
  box.style.display=box.style.display==='none'?'block':'none';
  if(box.style.display==='block')document.getElementById('impText').focus();
}
function submitImport(btn){
  var ta=document.getElementById('impText'),msg=document.getElementById('impMsg');
  var text=(ta.value||'').trim();
  if(!text){msg.style.color='#d29922';msg.textContent='先粘贴账号文本';return;}
  btn.disabled=true;msg.style.color='#8b949e';msg.textContent='导入中…';
  fetch('/api/accounts/import',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({text,defaults:{role:'standalone'},mastersOnly:false})})
    .then(function(r){return r.json();})
    .then(function(j){
      btn.disabled=false;
      if(!j.ok){msg.style.color='#f85149';msg.textContent='导入失败：'+(j.error||'未知错误');return;}
      msg.style.color='#3fb950';
      msg.textContent='已导入 '+j.added+' 个'+(j.updated?('，更新 '+j.updated+' 个'):'')+(j.skipped?('，跳过 '+j.skipped+' 个'):'');
      if(j.added>0){ta.value='';poll();}
    })
    .catch(function(){btn.disabled=false;msg.style.color='#f85149';msg.textContent='网络错误';});
}` : ''}
function act(id,kind,btn){
  btn.disabled=true;
  fetch(withCid('/api/accounts/'+id+(kind==='refresh'?'/qr-refresh':'/qr-resolve')),{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(kind==='refresh'?{}:{action:kind})})
    .then(function(r){return r.json();})
    .then(function(j){if(!j.ok){btn.disabled=false;alert(j.error||'操作失败');}poll();})
    .catch(function(){btn.disabled=false;});
}
function claim(id,btn){
  btn.disabled=true;
  fetch(withCid('/api/accounts/'+id+'/qr-claim'),{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
    .then(function(r){return r.json();})
    .then(function(j){if(!j.ok)alert(j.error||'已被认领');poll();})
    .catch(function(){btn.disabled=false;});
}
function release(id,btn){
  btn.disabled=true;
  fetch(withCid('/api/accounts/'+id+'/qr-release'),{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
    .then(function(){mine.delete(id);poll();})
    .catch(function(){btn.disabled=false;});
}
function mkBtn(t,s,fn){var b=h('button','padding:6px 12px;border-radius:6px;cursor:pointer;font-size:12px;'+s,t);b.onclick=function(){fn(b);};return b;}
function card(it){
  var c=h('div','background:#161b22;border:1px solid '+(it.id===focus?'#58a6ff':'#30363d')+';border-radius:10px;padding:14px'+(it.id===focus?';box-shadow:0 0 0 1px #58a6ff':''));
  var top=h('div','display:flex;align-items:baseline;gap:8px;min-width:0');
  var em=h('a','color:#e6edf3;font-size:14px;font-weight:600;text-decoration:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',it.email||it.id);
  em.href='/qr/'+it.id;em.target='_blank';em.title='打开详情页';
  top.appendChild(em);
  top.appendChild(h('span','color:#8b949e;font-size:11px;margin-left:auto;white-space:nowrap','换新 '+it.refresh+'/'+it.refreshLimit));
  c.appendChild(top);
  var box=h('div','margin-top:10px;display:flex;justify-content:center;align-items:center;min-height:120px');
  if(it.state==='unlocking'){
    box.appendChild(h('div','color:#d29922;font-size:13px;text-align:center;padding:30px 0','🔓 解锁中…<br><span style="font-size:11px">验证页正在完成解锁，请等待跳转</span>'));
  }else if(it.state==='manual_checking'){
    /* 复核中保留 mine——lease 继续静默续租（失败回 manual_qr 时认领不丢） */
    box.appendChild(h('div','color:#8b949e;font-size:13px;text-align:center;padding:30px 0','⏳ 正在核实扫码结果…<br><span style="font-size:11px">'+(it.detail||'等待验证结果')+'</span>'));
  }else if(it.claimedByMe&&it.hasQr&&it.mtime){
    mine.add(it.id);
    var img=h('img','width:220px;image-rendering:pixelated;background:#fff;padding:8px;border-radius:8px');
    img.src='/api/accounts/'+it.id+'/qr.png?t='+it.mtime;
    box.appendChild(img);
  }else if(it.claimed){
    mine.delete(it.id);
    box.appendChild(h('div','color:#8b949e;font-size:13px;text-align:center;padding:30px 0','🔒 '+(it.claimedBy||'其他操作者')+' 认领中<br><span style="font-size:11px">（'+Math.round((it.claimAgoMs||0)/1000)+'s 前）</span>'));
  }else if(it.hasQr&&it.mtime){
    mine.delete(it.id);
    box.appendChild(mkBtn('点击认领显示二维码','border:1px dashed rgba(88,166,255,.5);background:rgba(88,166,255,.08);color:#58a6ff;padding:26px 18px',function(b){claim(it.id,b);}));
  }else{
    box.appendChild(h('div','width:44px;height:44px;border:4px solid #30363d;border-top-color:#58a6ff;border-radius:50%;animation:qspin .9s linear infinite'));
  }
  c.appendChild(box);
  /* 无倒计时（2026-12-12 取消自动换新）：只显示静态状态文案；detail 带信号来源 */
  var cd=h('div','margin-top:8px;text-align:center;font-size:12px;color:#8b949e');
  cd.textContent=it.state==='unlocking'?'解锁中…':(it.state==='manual_checking'?'系统复核中…':(it.refreshRequested?'换新中…':(it.hasQr?'等待扫码':'生成中…')));
  if(it.detail)cd.title=it.detail;
  c.appendChild(cd);
  /* 码龄>5min 过期提醒：Google QR 长挂基本已失效，用户扫不上往往不知道原因（2026-12-14 裁决） */
  var qrAge=(serverNow?serverNow+(Date.now()-localAt):Date.now())-(it.mtime||0);
  if(it.state==='manual_qr'&&it.hasQr&&it.mtime&&qrAge>5*60*1000){
    c.appendChild(h('div','margin-top:6px;text-align:center;font-size:12px;color:#d29922','⚠ 这张码已生成超过 5 分钟，大概率已过期——扫不上请点「换一张」'));
  }
  /* 确认无效回炉提示：点了「已扫完」但 10s 内没捕到解锁跳转——detail 写明码过期嫌疑 */
  if(it.state==='manual_qr'&&it.hasQr&&/过期|未检测/.test(it.detail||'')){
    c.appendChild(h('div','margin-top:6px;text-align:center;font-size:12px;color:#d29922','⚠ '+String(it.detail).slice(0,90)));
  }
  /* 账号级解锁态：扫码「过门」≠ 解锁完成——API 探测仍要求验证时 Google 会再发码。
       把这句话写在卡上，「通过了还挂码」就不读成矛盾 */
  if(it.unlockState&&it.unlockState!=='unlocked'){
    var umap={eligible:'未解锁',verify:'待验证',ineligible:'不可解锁'};
    c.appendChild(h('div','margin-top:4px;text-align:center;font-size:11px;color:#6e7681','账号解锁态：'+(umap[it.unlockState]||it.unlockState)+(it.reqErr?' · '+it.reqErr:'')));
  }
  var lnk=h('div','margin-top:4px;text-align:center;font-size:11px;min-height:14px');
  if(it.claimedByMe&&it.qrUrl){var a=h('a','color:#58a6ff;text-decoration:none','扫不出？点验证链接 →');a.href=it.qrUrl;a.target='_blank';lnk.appendChild(a);}
  c.appendChild(lnk);
  var btns=h('div','display:flex;gap:8px;justify-content:center;margin-top:10px');
  if(it.claimedByMe&&it.state==='manual_qr'){
    btns.appendChild(mkBtn('✓ 已扫完','border:1px solid rgba(63,185,80,.45);background:rgba(63,185,80,.14);color:#3fb950',function(b){act(it.id,'done',b);}));
    btns.appendChild(mkBtn('↻ 换一张','border:1px solid rgba(88,166,255,.4);background:rgba(88,166,255,.12);color:#58a6ff',function(b){act(it.id,'refresh',b);}));
    btns.appendChild(mkBtn('✗ 终止','border:1px solid rgba(248,81,73,.35);background:transparent;color:#f85149',function(b){act(it.id,'fail',b);}));
    btns.appendChild(mkBtn('释放','border:1px solid #30363d;background:transparent;color:#8b949e',function(b){release(it.id,b);}));
  }
  c.appendChild(btns);
  /* 码级时间线（ScanSession）：本账号每张码 产码→认领→复核→判决 一条线 */
  var mine2=sessList.filter(function(s){return s.accountId===it.id;}).slice(0,4);
  if(mine2.length){
    var tl=h('div','margin-top:10px;border-top:1px dashed #21262d;padding-top:8px');
    mine2.forEach(function(s){
      var m=smarks[s.status]||smarks.pending;
      var row=h('div','font-size:11px;color:#8b949e;padding:1px 0;display:flex;gap:6px;align-items:baseline');
      row.appendChild(h('span','color:'+m[1]+';min-width:12px',m[0]));
      row.appendChild(h('span','','第'+(Number(s.refreshIdx)+1)+'码'));
      row.appendChild(h('span','color:'+m[1],m[2]));
      if(s.owner)row.appendChild(h('span','color:#58a6ff',s.owner));
      if(s.detail)row.appendChild(h('span','color:#6e7681;font-size:10px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px',s.detail));
      var tail=[];if(s.via)tail.push(vias[s.via]||s.via);tail.push(fmtAgo(s.resolvedAt||s.claimedAt||s.createdAt));
      row.appendChild(h('span','margin-left:auto;color:#6e7681;white-space:nowrap',tail.join(' · ')));
      tl.appendChild(row);
    });
    c.appendChild(tl);
  }
  return c;
}
function stateChip(a){
  var s=a.shellState||a.unlock||'';
  var map={qr_failed:'QR未完成',probe_failed:'复核失败',verify:'待验证',manual_qr:'扫码中',manual_checking:'复核中',unlocking:'解锁中',manual_confirmed:'待复核',bound_phone:'绑原手机',eligible:'未解锁',ineligible:'不可解锁',disabled:'已禁用',clean:'干净'};
  return s==='qr_unverified'?'结果未核实':map[s]||s||'未探测';
}
function unlock(id,btn){
  btn.disabled=true;
  fetch(withCid('/api/accounts/'+id+'/gcpunlock'),{method:'POST',headers:{'content-type':'application/json'},body:'{}'})
    .then(function(r){return r.json();})
    .then(function(j){if(!j.ok){btn.disabled=false;alert(j.error||'提交失败');}poll();})
    .catch(function(){btn.disabled=false;});
}
var candList=[];
function unlockAll(btn){
  /* 不走 /api/batch——那个端点能发任意 action，在公网白名单面内太宽；
     循环调单号 gcpunlock（白名单内）效果等价且暴露面最小。 */
  var ids=candList.filter(function(a){return !a.busy&&a.authorized;}).map(function(a){return a.id;});
  if(!ids.length)return;
  btn.disabled=true;
  Promise.all(ids.map(function(id){
    return fetch(withCid('/api/accounts/'+id+'/gcpunlock'),{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(function(r){return r.json();}).catch(function(){return null;});
  })).then(function(rs){
    var ok=rs.filter(function(j){return j&&j.ok;}).length;
    if(ok<ids.length)alert('已提交 '+ok+'/'+ids.length+'（其余提交失败）');
    poll();
  });
}
function accRow(a){
  var r=h('div','display:flex;align-items:center;gap:10px;padding:8px 12px;background:#161b22;border:1px solid #21262d;border-radius:8px;margin-bottom:6px');
  var em=h('span','color:#e6edf3;font-size:13px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0',a.email);
  r.appendChild(em);
  r.appendChild(h('span','color:#8b949e;font-size:11px;white-space:nowrap',stateChip(a)));
  if(a.probeError)r.appendChild(h('span','color:#6e7681;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:320px',a.probeError));
  var b=mkBtn(a.busy?'执行中…':(a.authorized?'解锁GCP':'未授权'),'margin-left:auto;border:1px solid '+(a.busy||!a.authorized?'#30363d':'rgba(63,185,80,.45)')+';background:'+(a.busy||!a.authorized?'transparent':'rgba(63,185,80,.14)')+';color:'+(a.busy||!a.authorized?'#8b949e':'#3fb950'),function(x){unlock(a.id,x);});
  if(a.busy||!a.authorized)b.disabled=true;
  r.appendChild(b);
  return r;
}
function renderAccs(list){
  candList=list;
  var w=document.getElementById('accs');w.innerHTML='';
  document.getElementById('acnt').textContent=list.length?('（'+list.length+'）'):'（无）';
  var all=document.getElementById('unlockAllBtn');
  all.style.display=list.length?'block':'none';
  all.disabled=!list.some(function(a){return !a.busy&&a.authorized;});
  list.forEach(function(a){w.appendChild(accRow(a));});
}
var sessList=[];
var smarks={pending:['◌','#8b949e','待扫'],claimed:['✋','#58a6ff','认领'],verifying:['⏳','#d29922','复核'],confirmed:['✓','#3fb950','通过'],unverified:['?','#d29922','未核实'],rejected:['↻','#d29922','判负'],aborted:['⊘','#f85149','终止'],failed:['✗','#f85149','失败'],expired:['⌛','#6e7681','过期']};
var vias={manual_checking:'人工确认',scan_unlocking:'解锁进度',scan_closed:'验证页关闭',scan_nav:'验证页跳转',manual:'人工'};
function render(items,sessions){
  sessList=sessions||[];
  var g=document.getElementById('grid');g.innerHTML='';
  document.getElementById('cnt').textContent=items.length?('共 '+items.length+' 个'):'队列为空';
  document.getElementById('empty').style.display=items.length?'none':'block';
  items.forEach(function(it){g.appendChild(card(it));});
}
/* 渠道视图标识：渠道账号的页面在标题旁写明「只看本渠道账号」。 */
function renderScope(d){
  var elx=document.getElementById('scope');
  if(!elx)return;
  var sc=(d&&d.scope)||'';
  if(!sc){
    /* 无效 cid（账号不存在/不是渠道）：明确说出来，别静默显示成全量 */
    if(CID_BAD){elx.style.display='inline-block';elx.textContent='渠道不存在，已显示全部';elx.title='URL 里的 cid 不是有效的渠道账号';return;}
    elx.style.display='none';elx.textContent='';return;
  }
  elx.style.display='inline-block';
  elx.textContent=(d&&d.viewAs)?('渠道视图：'+CID_EMAIL):'本渠道视图';
  elx.title='只显示本渠道的扫码记录与待解锁账号（未绑定账号也可见，谁先操作归谁）';
  /* 管理员代看时给一条回到全量的路（渠道本人不需要） */
  if(d&&d.viewAs&&!document.getElementById('scopeAll')){
    var a=document.createElement('a');
    a.id='scopeAll';a.href='/qrs';a.textContent='看全部渠道 →';
    a.style.cssText='font-size:12px;color:#58a6ff;text-decoration:none;margin-left:2px';
    elx.parentNode.insertBefore(a,elx.nextSibling);
  }
}
function fmtAgo(ts){
  var s=Math.max(0,Math.round((Date.now()-Number(ts||0))/1000));
  return s<60?s+'s 前':(s<3600?Math.floor(s/60)+'m 前':Math.floor(s/3600)+'h 前');
}
function renderDone(){
  renderQrReport(sessList);
}
/* 认领静默续租（2026-12-12 改为纯手动刷新后唯一保留的后台请求）：
   只续 lease 不动界面——防止扫码耗时超过 120s 认领被别人捡走。 */
var lastRenew=0;
function renewMine(){
  if(Date.now()-lastRenew<30000)return;
  lastRenew=Date.now();
  mine.forEach(function(id){
    fetch(withCid('/api/accounts/'+id+'/qr-claim'),{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).catch(function(){});
  });
}
/* 周期刷新（2026-12-14 v2 用户裁决）：基线 15s 一刷保持队列/明细/候选新鲜；
   转发态加速=任一卡片在换新中/复核中/生成中时 2.5s 跟刷（~120s 窗），落定回落 15s；
   后台标签页跳过请求，手动「↻ 刷新」仍可用。 */
var transTimer=null,transUntil=0,IDLE_MS=15000;
function transientOn(it){return it.refreshRequested||it.state==='manual_checking'||it.state==='unlocking'||(it.state==='manual_qr'&&!it.hasQr);}
function schedule(ms){if(transTimer)clearTimeout(transTimer);transTimer=setTimeout(function(){transTimer=null;poll();},ms);}
function poll(){
  if(document.hidden){schedule(IDLE_MS);return;}
  fetch(withCid('/api/qr-queue'),{cache:'no-store'}).then(function(r){return r.json();}).then(function(d){
    if(d.ok){
      serverNow=d.serverTime;localAt=Date.now();statsMap=d.stats||{};renderOwner();renderScope(d);render(d.items||[],d.sessions||[]);renderDone();renderAccs(d.candidates||[]);renewMine();
      if((d.items||[]).some(transientOn)){
        if(!transUntil)transUntil=Date.now()+120000;
        if(Date.now()<transUntil){schedule(2500);return;}
      }
      transUntil=0;
    }
    schedule(IDLE_MS);
  }).catch(function(){schedule(IDLE_MS);});
}
renderOwner();setInterval(renewMine,30000);poll();
</script>`);
    }

    /* QR 查看页：独立 URL；列表只给链接。2026-12-12 改版：无倒计时无自动换新，
       手动「换一张」+ 手动刷新；扫码成功靠挑战页状态（unlocking/跳页）自动复核。 */
    const mQrView = p.match(/^\/qr\/([0-9a-f]+)$/);
    if (mQrView && method === 'GET') {
      const acc = getAccount(mQrView[1]);
      /* 单码页也支持 cid（管理员从渠道视图点进某张码时，动作仍记在该渠道名下） */
      const viewCid = req.user.role === 'channel' ? '' : String(new URL(req.url, 'http://x').searchParams.get('cid') || '').trim();
      const viewCidUser = viewCid ? getUser(viewCid) : null;
      const cidQ = viewCidUser && viewCidUser.role === 'channel' ? `?cid=${encodeURIComponent(viewCid)}` : '';
      if (!acc) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:60px">账号不存在</body>');
      }
      const qrFile = `${process.cwd()}/data/qr/${acc.id}.png`;
      const hasQr = fs.existsSync(qrFile);
      let mtime = 0;
      try { mtime = hasQr ? fs.statSync(qrFile).mtimeMs : 0; } catch { mtime = 0; }
      const sh = acc.agy?.shell || {};
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>QR 验证 - ${acc.email}</title>
<body style="margin:0;font-family:sans-serif;background:#0d1117;color:#e6edf3;display:flex;flex-direction:column;align-items:center;min-height:100vh;padding-top:32px">
<h2 style="margin:0 0 6px">${acc.email}</h2>
<div style="color:#8b949e;font-size:14px;margin-bottom:10px">GCP 验证 QR · 码失效手动「换一张」 · 最多 ${QR_REFRESH_LIMIT} 次 · 扫码成功自动复核</div>
<div style="margin-bottom:10px"><button onclick="poll()" style="padding:4px 14px;border:1px solid #30363d;background:transparent;color:#8b949e;border-radius:6px;cursor:pointer;font-size:12px">↻ 刷新状态</button></div>
<div id="round" style="color:#8b949e;font-size:13px;margin-bottom:8px"></div>
<div id="cd" style="font-size:16px;font-weight:600;margin-bottom:12px;color:#8b949e"></div>
<style>@keyframes qrspin{to{transform:rotate(360deg)}}</style>
<img id="qr" src="" style="width:min(88vw,560px);image-rendering:pixelated;background:#fff;padding:12px;border-radius:10px;display:none">
<div id="spin" style="display:none;width:56px;height:56px;margin:24px auto;border:5px solid #30363d;border-top-color:#58a6ff;border-radius:50%;animation:qrspin .9s linear infinite"></div>
<div id="claimBox" style="display:none;margin:10px 0"></div>
<div id="qrlink" style="margin-top:10px;font-size:14px"></div>
<div id="tip" style="color:#8b949e;font-size:13px;margin-top:14px;max-width:680px;text-align:center;line-height:1.7"></div>
<div id="actions" style="display:flex;gap:10px;margin-top:16px">
  <button id="doneBtn" style="padding:8px 16px;border:1px solid rgba(63,185,80,.45);background:rgba(63,185,80,.14);color:#3fb950;border-radius:7px;cursor:pointer">✓ 已扫完</button>
  <button id="reBtn" style="padding:8px 16px;border:1px solid rgba(88,166,255,.4);background:rgba(88,166,255,.12);color:#58a6ff;border-radius:7px;cursor:pointer">↻ 换一张</button>
  <button id="failBtn" style="padding:8px 16px;border:1px solid rgba(248,81,73,.35);background:transparent;color:#f85149;border-radius:7px;cursor:pointer">✗ 终止</button>
</div>
<div id="probe" style="color:#8b949e;font-size:12px;margin-top:14px;max-width:720px;text-align:center;line-height:1.7"></div>
<script>
var accountId=${JSON.stringify(acc.id)};
var CIDQ=${JSON.stringify(cidQ)};
var statusUrl='/api/accounts/'+accountId+'/qr-status'+CIDQ;
var imgUrl='/api/accounts/'+accountId+'/qr.png';
var mine=false;
var mtime=${mtime};
var shellState=${JSON.stringify(sh.state || '')};
var refresh=${Number(sh.refresh || 0)};
var refreshLimit=${QR_REFRESH_LIMIT};
var reqState={ok:false,checkedAt:0,status:0,error:''};
var finished=false;
function el(id){return document.getElementById(id)}
function fmtReq(r){
  if(!r || !r.checkedAt) return '等待探测复核';
  return '最新探测：'+(r.ok?'成功':'失败')+(r.status?' · HTTP '+r.status:'')+(r.error?' · '+r.error:'');
}
function setButtons(show){
  el('actions').style.display=show?'flex':'none';
}
function applyState(st){
  shellState=st.state||''; refresh=Number(st.refresh||0); reqState=st.requestProbe||reqState;
  var ql=el('qrlink'); ql.textContent='';
  if(shellState==='manual_qr' && st.qrUrl && st.claimedByMe){
    var a=document.createElement('a');
    a.href=st.qrUrl; a.target='_blank'; a.rel='noopener';
    a.style.color='#58a6ff'; a.style.wordBreak='break-all';
    a.textContent='扫不出？手机直接打开验证链接 →';
    ql.appendChild(a);
  }
  /* 认领状态机：mine=我持有。claimedByMe→显示图+操作；他人认领→锁提示；
     未认领→「点击认领」按钮（默认不显示二维码）。 */
  mine=Boolean(st.claimedByMe);
  var cb=el('claimBox'); cb.innerHTML=''; cb.style.display='none';
  var showImg=shellState==='manual_qr' && st.hasQr && st.mtime && mine;
  if(showImg && st.mtime!==mtime || (showImg && !el('qr').src)){
    mtime=st.mtime;
    el('qr').src=imgUrl+'?t='+mtime;
  }
  el('qr').style.display=showImg?'block':'none';
  if(shellState==='manual_qr' && st.hasQr && !mine){
    cb.style.display='block';
    if(st.claimed){
      cb.innerHTML='<span style="color:#8b949e;font-size:13px">🔒 已被其他操作者认领'+(st.claimedBy?'（'+String(st.claimedBy).slice(0,12)+'）':'')+'</span>';
    }else{
      var b=document.createElement('button');
      b.textContent='点击认领显示二维码';
      b.style.cssText='padding:10px 22px;border:1px dashed rgba(88,166,255,.5);background:rgba(88,166,255,.08);color:#58a6ff;border-radius:8px;cursor:pointer;font-size:15px';
      b.onclick=function(){claimQr()};
      cb.appendChild(b);
    }
  }
  el('spin').style.display=(shellState==='manual_qr' && !st.hasQr)?'block':'none';
  el('round').textContent=shellState==='manual_qr' ? ('已换新 '+refresh+'/'+refreshLimit) : '';
  setButtons(shellState==='manual_qr' && mine);
  el('cd').style.color='#8b949e';
  if(shellState==='manual_qr'){
    /* 码龄>5min 过期提醒：Google QR 长挂基本已失效，扫不上通常是码死了不是没扫好 */
    var qrStale=Boolean(st.hasQr&&st.mtime&&(Date.now()-st.mtime>5*60*1000));
    el('cd').textContent=st.hasQr?(qrStale?'等待扫码（码可能已过期）':'等待扫码'):'生成中…';
    if(qrStale)el('cd').style.color='#d29922';
    el('tip').textContent=qrStale?'⚠ 这张码已生成超过 5 分钟，大概率已过期——扫不上请点「换一张」换新码再扫。':(!st.hasQr?'正在生成/换新 QR，请稍候…':(mine?((st.detail&&/过期|未检测/.test(st.detail))?('⚠ '+st.detail):'扫码后页面会自动复核；码失效点「换一张」、扫完也可点「已扫完」。'):(st.claimed?'该码已被其他操作者认领。':'先认领再扫码——防止多人扫同一张码。')));
  } else if(shellState==='unlocking'){
    el('cd').textContent='解锁中…';
    el('cd').style.color='#d29922';
    el('tip').textContent=st.detail||'验证页正在完成解锁——请等待它自行跳转，不要关闭页面。';
  } else if(shellState==='manual_checking'){
    el('cd').textContent='系统复核中…';
    el('tip').textContent=st.detail||'正在核实扫码结果。';
  } else if(shellState==='manual_confirmed'){
    el('cd').textContent='待复核';
    el('tip').textContent='正在核实扫码结果，尚未计入成功次数。';
  } else if(shellState==='clean'){
    el('cd').textContent=reqState.ok?'已完成':'尚未核实';
    el('tip').textContent=reqState.ok?'验证完成，可关闭本页。':'尚未收到通过结果。';
  } else if(shellState==='qr_unverified'){
    el('cd').textContent='未核实';
    el('tip').textContent=st.detail||'未取得最终结果，请人工核对。';
    finished=true;
  } else if(shellState==='probe_failed'){
    el('cd').textContent='复核未过';
    el('tip').textContent='复核未通过，未确认扫码成功。';
    finished=true;
  } else if(shellState==='qr_failed'){
    el('cd').textContent='已结束';
    el('tip').textContent=st.detail||'QR 流程已结束。';
    finished=true;
  } else {
    el('cd').textContent='--';
    el('tip').textContent=st.detail||'暂无 QR 任务。';
  }
  if(shellState==='clean' && reqState.ok) finished=true;
  el('probe').textContent=fmtReq(reqState);
}
/* 周期刷新（2026-12-14 v2 用户裁决）：等扫中 10s 一刷（他人认领/自动信号复核即时可见）；
   转发态加速=换新中/复核中/已确认待探测/生成中期间 2.5s 跟刷（~180s 窗），落定回落 10s；
   终局（clean+probe ok / qr_failed / probe_failed）停表；后台标签页跳过。 */
var transTimer=null,transUntil=0,IDLE_MS=10000;
function transientOn(st){return st.refreshRequested||st.state==='manual_checking'||st.state==='unlocking'||st.state==='manual_confirmed'||(st.state==='manual_qr'&&!st.hasQr);}
function schedule(ms){if(transTimer)clearTimeout(transTimer);transTimer=setTimeout(function(){transTimer=null;poll();},ms);}
async function poll(){
  if(document.hidden){schedule(IDLE_MS);return;}
  try{
    var r=await fetch(statusUrl,{cache:'no-store'});
    var st=await r.json();
    if(st.ok){ applyState(st); renewMine();
      if(transientOn(st)){
        if(!transUntil)transUntil=Date.now()+180000;
        if(Date.now()<transUntil){schedule(2500);return;}
      }
      transUntil=0;
    }
  }catch(e){}
  if(!finished)schedule(IDLE_MS);
}
async function resolveQr(action){
  if(shellState!=='manual_qr') return;
  el('doneBtn').disabled=true; el('failBtn').disabled=true;
  try{
    await fetch('/api/accounts/'+accountId+'/qr-resolve'+CIDQ,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:action})});
  }catch(e){}
  poll();
}
async function claimQr(){
  try{
    var r=await fetch('/api/accounts/'+accountId+'/qr-claim'+CIDQ,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
    var j=await r.json();
    if(!j.ok) el('tip').textContent=j.error||'认领失败';
  }catch(e){}
  poll();
}
/* 持有者静默续租：页面开着时每 30s 续一次，防 120s lease 过期被别人捡走（不碰界面） */
var lastRenew=0;
function renewMine(){
  if(!mine||Date.now()-lastRenew<30000)return;
  lastRenew=Date.now();
  fetch('/api/accounts/'+accountId+'/qr-claim'+CIDQ,{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).catch(function(){});
}
async function refreshQr(){
  if(shellState!=='manual_qr') return;
  el('reBtn').disabled=true;
  try{
    var r=await fetch('/api/accounts/'+accountId+'/qr-refresh'+CIDQ,{method:'POST'});
    var j=await r.json();
    if(j.ok){ el('tip').textContent='正在换新 QR…'; }
    else { el('tip').textContent='换新失败：'+(j.error||'未知错误'); el('reBtn').disabled=false; }
  }catch(e){ el('reBtn').disabled=false; }
  poll();
}
el('doneBtn').onclick=function(){resolveQr('done')};
el('failBtn').onclick=function(){resolveQr('fail')};
el('reBtn').onclick=function(){refreshQr()};
setInterval(renewMine,30000); poll();
</script>`);
    }

    /* QR 手动换新：manual_qr 中打 refreshRequested 旗标；runner 的 waitForManual
       每 1.5s 轮询到就立即走换新分支（无倒计时/自动换新——全靠手动触发）。仍计入 3 次上限。 */
    const mQrRefresh = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr-refresh$/);
    if (mQrRefresh && method === 'POST') {
      const acc = getAccount(mQrRefresh[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      const sh = acc.agy?.shell || {};
      if (sh.state !== 'manual_qr') {
        return sendJson(res, 409, { ok: false, error: `当前状态（${sh.state || '无'}）不在扫码等待中` });
      }
      if (Number(sh.refresh || 0) >= QR_REFRESH_LIMIT) {
        return sendJson(res, 409, { ok: false, error: `已达换新上限 ${QR_REFRESH_LIMIT} 次` });
      }
      const prev = acc.agy || {};
      await patchAccount(acc.id, {
        agy: { ...prev, shell: { ...sh, refreshRequested: true, checkedAt: Date.now() } }
      });
      /* 当前码会话判 expired（换新顶替）；runner regen 产新码时开新 session */
      await qrSessionResolve(acc.id, { result: 'expired', via: 'manual', detail: '操作员点「换一张」' }).catch(() => {});
      return sendJson(res, 200, { ok: true });
    }

    /* QR 人工确认生命周期（2026-12-12 改版）：
       done=manual_checking（runner 复核挑战页/gate Verify 门后才转 manual_confirmed）/ fail=qr_failed。
       复核由仍在跑的 shellunlock 任务执行；任务不在（重启残留）时兜底拉一个 gcpunlock。 */
    const mQrResolve = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr-resolve$/);
    if (mQrResolve && method === 'POST') {
      const body = await readBody(req);
      const acc = getAccount(mQrResolve[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      const action = String(body.action || '');
      if (!['done', 'fail'].includes(action)) return sendJson(res, 400, { ok: false, error: 'action 需为 done/fail' });
      const prev = acc.agy || {};
      const sh0 = prev.shell || {};
      if (!['manual_qr', 'manual_checking', 'unlocking'].includes(sh0.state || '')) {
        return sendJson(res, 409, { ok: false, error: `当前状态（${sh0.state || '无'}）不在扫码等待中` });
      }
      const fs = await import('node:fs');
      fs.unlink(`${process.cwd()}/data/qr/${acc.id}.png`, () => {});
      if (action === 'done') {
        if (!prev.refreshToken) {
          const detail = '人工确认后无法复核：缺少反重力 refreshToken';
          await patchAccount(acc.id, { agy: { ...prev, shell: { state: 'qr_failed', detail, checkedAt: Date.now(), source: 'manual' } } });
          await addHistory(acc.id, { action: 'shellunlock', ok: false, detail });
          return sendJson(res, 400, { ok: false, state: 'qr_failed', error: detail });
        }
        if (['manual_checking', 'unlocking'].includes(sh0.state)) {
          /* 复核/解锁已在途——done 幂等直返，别重复触发复核 */
          return sendJson(res, 200, { ok: true, state: sh0.state });
        }
        /* 归属：确认者 = 当前登录账号（2026-12-14 改制；不再读 body.owner）。
           cid 视图下（管理员代渠道看）算该渠道的——与渠道本人操作一致。
           记进 shell.scanOwner + session.owner，runner 复核通过时计入 qrStats。 */
        const who = actingUser(req, url).id;
        const detail = '操作员已提交扫码确认，系统复核中…';
        await patchAccount(acc.id, {
          agy: { ...prev, shell: { ...sh0, state: 'manual_checking', detail, checkedAt: Date.now(), source: 'manual', scanOwner: who } }
        });
        await qrSessionVerifying(acc.id, 'manual_checking').catch(() => {});
        await qrSessionClaim(acc.id, who, { leaseMs: QR_CLAIM_MS }).catch(() => {});
        /* 操作即绑定：渠道账号确认扫码 → 账号记到该渠道名下（未绑定才写） */
        await bindAccountToChannelUser(acc.id, who).catch(() => null);
        /* 兜底：shellunlock 任务已不在（重启/异常）时拉新 gcpunlock 接管复核——
           它先跑探测，未通才重走 Cloud Shell+QR。有活任务时任务自己复核，别抢。 */
        let jobId = '';
        const live = runner.jobList(500).some((j) =>
          j.accountId === acc.id && ['queued', 'running'].includes(j.state) && ['gcpunlock', 'shellunlock'].includes(j.action)
        );
        if (!live) {
          try {
            jobId = runner.submit({ accountId: acc.id, action: 'gcpunlock' })?.id || '';
          } catch (e) {
            if (e?.code !== 'DUPLICATE_JOB') throw e;
          }
        }
        return sendJson(res, 200, { ok: true, state: 'manual_checking', jobId });
      }
      const detail = '人工终止：QR 扫码验证未完成';
      await patchAccount(acc.id, { agy: { ...prev, shell: { ...sh0, state: 'qr_failed', detail, checkedAt: Date.now(), source: 'manual' } } });
      await addHistory(acc.id, { action: 'shellunlock', ok: false, detail });
      await qrSessionResolve(acc.id, { result: 'aborted', via: 'manual', detail: '操作员点「终止」' }).catch(() => {});
      return sendJson(res, 200, { ok: true, state: 'qr_failed' });
    }

    /* QR 截图端点（2026-12-10 人工扫码模式）：shellunlock 保鲜循环产物 */
    const mQr = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr\.png$/);
    if (mQr && method === 'GET') {
      const fs = await import('node:fs');
      const qrFile = `${process.cwd()}/data/qr/${mQr[1]}.png`;
      if (!fs.existsSync(qrFile)) return sendJson(res, 404, { ok: false, error: '无 QR 截图' });
      /* 认领门控：有活跃认领时非持有者不给图——防止两个操作员同时扫同一张码。
         持有者 = 登录账号 id（2026-12-14 改制）。 */
      const claim = qrClaimLive(mQr[1]);
      const want = req.user.id;
      if (claim && want !== claim.owner) {
        return sendJson(res, 403, { ok: false, error: '该 QR 已被其他操作者认领', claimedBy: claim.owner });
      }
      const buf = fs.readFileSync(qrFile);
      /* 抠取产物不一定是 PNG（原图可能是 jpeg/webp）：按文件魔数嗅探真实类型，
         再退回 shell.qrMime，最后才默认 png——浏览器按声明类型渲染，写错会白图。 */
      let mime = 'image/png';
      if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) mime = 'image/jpeg';
      else if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF') mime = 'image/webp';
      else if (buf.length > 4 && buf.toString('ascii', 0, 4) === 'GIF8') mime = 'image/gif';
      res.writeHead(200, { 'content-type': mime, 'cache-control': 'no-store', 'content-length': buf.length });
      return res.end(buf);
    }

    const mAcc = p.match(/^\/api\/accounts\/([0-9a-f]+)$/);
    if (mAcc && method === 'GET') {
      const acc = getAccount(mAcc[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      /* 渠道角色只能看自己名下或公共池的号（防止猜 id 读取别家渠道的号） */
      if (!channelUserCanSeeAccount(acc, req.user.role === 'channel' ? req.user : null)) {
        return sendJson(res, 403, { ok: false, error: '该账号不属于你' });
      }
      const snapshot = snapshotAccounts(0);
      const account = accountView(acc, { secrets: true, snapshot });
      if (acc.role === 'master') {
        // Full roster regardless of the dashboard filter. Only the master itself has a secrets view.
        account.containerChildren = childrenOf(snapshot, acc.id).filter(c => c.role === 'child')
          .sort((a,b) => (a.createdAt || 0) - (b.createdAt || 0) || a.email.localeCompare(b.email))
          .map(c => ({ id: c.id, parentId: c.parentId, email: c.email, inviteState: c.inviteState,
            dead: c.screen?.state === 'dead' || c.status === 'dead', lastLoginAt: c.lastLoginAt || 0, shellState: c.agy?.shell?.state || '' }));
      }
      return sendJson(res, 200, { ok: true, account, profileBytes: profileSize(acc) });
    }
    if (mAcc && method === 'PATCH') {
      const body = await readBody(req);
      const allow = [
        'password',
        'totp',
        'recovery',
        'proxy',
        'label',
        'timezone',
        'locale',
        'tags',
        'proxyCountry',
        'browser',
        // 角色 / 分组 / 归属：导入之后想改就靠这几个
        'role',
        'parentId',
        'parentEmail',
        'groupKey'
      ];
      const patch = {};
      for (const k of allow) if (k in body) patch[k] = body[k];
      // 单账号浏览器覆盖：只接受这 4 个值（'' = 跟随全局）
      if ('browser' in patch) {
        const b = String(patch.browser == null ? '' : patch.browser).trim().toLowerCase();
        if (!ACCOUNT_BROWSERS.includes(b)) {
          return sendJson(res, 400, {
            ok: false,
            error: `browser 只能是 ${ACCOUNT_BROWSERS.map((x) => `'${x}'`).join(' | ')}`
          });
        }
        patch.browser = b;
      }
      if ('proxy' in patch && patch.proxy) {
        const parsed = parseProxy(patch.proxy);
        if (!parsed) return sendJson(res, 400, { ok: false, error: '代理格式无法识别' });
        patch.proxy = patch.proxy.trim();
      }
      // ---- 角色 / 归属 ----
      const roleIn = 'role' in patch ? String(patch.role == null ? '' : patch.role).trim().toLowerCase() : null;
      if (roleIn !== null && roleIn !== '' && !['master', 'child', 'standalone'].includes(roleIn)) {
        return sendJson(res, 400, { ok: false, error: "role 只能是 'master' | 'child' | 'standalone'" });
      }
      // parentEmail → parentId（找不到就 400，避免写进一个悬空引用）
      if ('parentEmail' in patch && patch.parentEmail) {
        const pe = String(patch.parentEmail).trim().toLowerCase();
        if (pe) {
          const parent = listAccounts().find((x) => String(x.email || '').toLowerCase() === pe);
          if (!parent) return sendJson(res, 400, { ok: false, error: `找不到母号 ${pe}` });
          patch.parentId = parent.id;
        } else {
          patch.parentId = '';
        }
      }
      /* 不关联子号合法（2026-12-07 用户裁决）：role=child 不再强制母号——
         未关联子号是一等公民，关联走 batch-edit/划分 UI */

      if (roleIn === 'master' || roleIn === 'standalone') {
        patch.parentId = '';
        patch.parentEmail = '';
      }
      if (roleIn === 'master') {
        patch.capacity = Number(config.family?.perAccountInviteLimit ?? 5);
      } else if (roleIn === 'child' || roleIn === 'standalone') {
        patch.capacity = 0;
      }
      if ('groupKey' in patch) {
        patch.groupKey = String(patch.groupKey == null ? '' : patch.groupKey).trim().slice(0, 40);
      }
      const acc = await patchAccount(mAcc[1], patch);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      return sendJson(res, 200, { ok: true, account: accountView(acc) });
    }
    if (mAcc && method === 'DELETE') {
      if (['1', 'true', 'yes'].includes(String(url.searchParams.get('soft') || '').toLowerCase())) {
        const r = await softRemoveAccounts([mAcc[1]]);
        return sendJson(res, 200, { ok: true, removed: r.removed, soft: true });
      }
      const envs = await purgeEnvsBeforeDelete([mAcc[1]]);
      const n = await removeAccounts([mAcc[1]]);
      return sendJson(res, 200, { ok: true, removed: n, envs });
    }

    /* ---------------- 清理死号（子号/独立号；母号不自动清理） ----------------
       dryRun=true 只返回名单+原因预览（含会走母号踢出的子集）；真跑两路：
       - 有 parentId 且母号存在 → 提交母号 familyremove job（autoClean），协议踢出
         家庭组后 job 完成钩子把已标死的子号删掉——不留家庭幽灵成员占席位；
       - 无家庭归属 → removeAccountsEx 直接删（代理回池）。
       死号口径 = deadReasonOf：掉登录/人机验证码族/反重力封禁或掉授权。 */
    if (method === 'POST' && p === '/api/accounts/cleanup-dead') {
      const body = await readBody(req).catch(() => ({}));
      const scope = String(body.scope || 'children');
      const targets = listAccounts({}).filter((a) => {
        if (a.role === 'master') return false;
        if (scope === 'selected') return Array.isArray(body.ids) && body.ids.map(String).includes(a.id);
        return ['child', 'standalone'].includes(a.role || 'child');
      });
      const dead = targets.map((a) => ({ id: a.id, email: a.email, parentId: a.parentId || '', reason: deadReasonOf(a) })).filter((x) => x.reason);
      /* 按母号分组的踢出路（占家庭席位的死号必须先从 Google 家庭组移除再删） */
      const byMaster = new Map();
      const direct = [];
      for (const d of dead) {
        const master = d.parentId ? getAccount(d.parentId) : null;
        if (master) (byMaster.get(d.parentId) || byMaster.set(d.parentId, []).get(d.parentId)).push(d);
        else direct.push(d);
      }
      if (body.dryRun) {
        const kicked = [...byMaster.values()].flat().map((d) => ({ email: d.email, reason: d.reason, master: getAccount(d.parentId)?.email || '' }));
        return sendJson(res, 200, { ok: true, dryRun: true, count: dead.length, dead, kickCount: kicked.length, kicked });
      }
      const kickJobs = [];
      for (const [mid, items] of byMaster) {
        const master = getAccount(mid);
        try {
          const job = runner.submit({
            accountId: mid,
            action: 'familyremove',
            params: {
              members: items.map((x) => ({ email: x.email, childId: x.id })),
              auto: true,
              autoClean: true
            }
          });
          kickJobs.push({ master: master.email, job: job.id, children: items.map((x) => x.email) });
          logger.info(`清理死号：${items.length} 个死号子号经母号 ${master.email} 排入踢出家庭（job ${job.id}）`);
        } catch (e) {
          /* 该母号已有踢出任务在跑——下轮清理接着收（不在本次直接删，防家庭幽灵） */
          logger.warn(`清理死号：母号 ${master.email} 已有踢出任务在跑，${items.length} 个子号延至下轮（${e.message}）`);
        }
      }
      /* 死号直删同样连带清窗（独立号有自己的 Roxy 环境；子号走 role 闸自动跳过） */
      const envs = await purgeEnvsBeforeDelete(direct.map((x) => x.id));
      const r = await removeAccountsEx(direct.map((x) => x.id), {});
      if (r.removed) logger.info(`清理死号：直接删除 ${r.removed} 个（${direct.map((x) => `${x.email}·${x.reason}`).join('；') || '无'}）${envs.deletedWindows ? `，连带删窗 ${envs.deletedWindows} 个` : ''}`);
      runner.emit('accounts', listAccounts());
      return sendJson(res, 200, { ok: true, removed: r.removed, count: dead.length, dead, kickJobs, kicked: kickJobs.reduce((n, k) => n + k.children.length, 0) });
    }

    /* ---------------- profile 管理（大小 / 删除 / 重置） ---------------- */
    const mProfile = p.match(/^\/api\/accounts\/([0-9a-f]+)\/profile$/);
    if (mProfile && (method === 'GET' || method === 'DELETE')) {
      const acc = getAccount(mProfile[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });

      if (method === 'GET') {
        let st;
        try {
          st = profileStats(acc);
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: e.message });
        }
        return sendJson(res, 200, {
          ok: true,
          email: acc.email,
          path: st.path,
          bytes: st.bytes,
          files: st.files,
          exists: st.exists
        });
      }

      // DELETE：连目录一起删（账号记录保留，删号走 DELETE /api/accounts/:id）
      let r;
      try {
        r = await deleteProfile(acc);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
      return sendJson(res, 200, {
        ok: true,
        removed: true,
        email: r.email,
        path: r.path,
        freedBytes: r.freedBytes,
        files: r.files,
        existed: r.existsBefore,
        closed: r.closed
      });
    }

    const mProfileReset = p.match(/^\/api\/accounts\/([0-9a-f]+)\/profile\/reset$/);
    if (mProfileReset && method === 'POST') {
      const acc = getAccount(mProfileReset[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      // reset 与 delete 的落地动作相同（都是删目录），语义差别只在调用方：
      // reset 明确保留账号记录与状态，账号下次启动等于全新 profile。
      let r;
      try {
        r = await deleteProfile(acc);
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: e.message });
      }
      logger.info(`重置 profile: ${acc.email}（释放 ${r.freedBytes} 字节）`);
      return sendJson(res, 200, {
        ok: true,
        removed: true,
        reset: true,
        email: r.email,
        path: r.path,
        freedBytes: r.freedBytes,
        files: r.files,
        existed: r.existsBefore,
        closed: r.closed
      });
    }

    /* ---------------- 母子账号树：子号列表 / 挂载 / 解除 ---------------- */
    const mContainerBatch = p.match(/^\/api\/accounts\/([0-9a-f]+)\/container-batch$/);
    if (mContainerBatch && method === 'POST') {
      const parentId = mContainerBatch[1];
      if (!getAccount(parentId)) return sendJson(res, 404, { ok: false, error: '母号不存在' });
      const body = await readBody(req);
      try {
        const result = runner.submitContainerBatch(parentId, body?.action, body?.ids);
        return sendJson(res, 200, { ok: true, ...result });
      } catch (e) {
        if (e.code !== 'INVALID_CONTAINER_BATCH') throw e;
        return sendJson(res, 400, { ok: false, error: e.message });
      }
    }
    const mContainerAnswer = p.match(/^\/api\/accounts\/([0-9a-f]+)\/container-jobs\/([0-9a-f]+)\/answer$/);
    if (mContainerAnswer && method === 'POST') {
      const [, parentId, jobId] = mContainerAnswer;
      const { answer } = (await readBody(req)) || {};
      if (answer !== 'done' && answer !== 'skip') return sendJson(res, 400, { ok: false, error: '请选择确认或跳过' });
      if (!runner.answerManual(parentId, jobId, answer)) return sendJson(res, 409, { ok: false, error: '此容器没有这项待确认任务' });
      return sendJson(res, 200, { ok: true });
    }

    const mChildren = p.match(/^\/api\/accounts\/([0-9a-f]+)\/children$/);
    if (mChildren && method === 'GET') {
      const all = snapshotAccounts(0);
      const acc = all.find((a) => a.id === mChildren[1]) || getAccount(mChildren[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      return sendJson(res, 200, {
        ok: true,
        master: accountView(acc, { snapshot: all }),
        children: childrenOf(all, acc.id)
          .slice()
          .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
          .map((a) => accountView(a, { snapshot: all })),
        slots: slotsFor(acc, all)
      });
    }

    const mAdopt = p.match(/^\/api\/accounts\/([0-9a-f]+)\/adopt$/);
    if (mAdopt && method === 'POST') {
      const body = await readBody(req);
      const all = snapshotAccounts(0);
      const master = all.find((a) => a.id === mAdopt[1]) || getAccount(mAdopt[1]);
      if (!master) return sendJson(res, 404, { ok: false, error: '母号不存在' });

      const role = roleOf(master, all);
      const slotsNow = slotsFor(master, all);
      if (role === 'child' || master.parentId) {
        return sendJson(res, 409, {
          ok: false,
          error: '该账号本身挂在别的母号下，不能再作为母号',
          capacity: slotsNow.capacity,
          parentId: master.parentId || '',
          parentEmail: master.parentEmail || ''
        });
      }

      const childIds = toIdList(body.childIds);
      if (!childIds.length) return sendJson(res, 400, { ok: false, error: 'childIds 不能为空' });
      if (childIds.includes(master.id)) {
        return sendJson(res, 400, { ok: false, error: '不能把母号挂到自己下面' });
      }
      const missing = childIds.filter((cid) => !all.some((a) => a.id === cid));
      if (missing.length) {
        return sendJson(res, 404, { ok: false, error: `账号不存在: ${missing.join(',')}` });
      }

      const chain = ancestorIds(master.id, all);
      const conflicts = [];
      let incoming = 0;
      for (const cid of childIds) {
        const child = all.find((a) => a.id === cid);
        if (roleOf(child, all) === 'master' || childrenOf(all, cid).length) {
          conflicts.push({ id: cid, email: child.email, reason: 'target_is_master' });
          continue;
        }
        if (chain.includes(cid)) {
          conflicts.push({ id: cid, email: child.email, reason: 'cycle' });
          continue;
        }
        if (child.parentId && child.parentId !== master.id) {
          conflicts.push({
            id: cid,
            email: child.email,
            reason: 'already_has_parent',
            parentId: child.parentId,
            parentEmail: child.parentEmail || all.find((a) => a.id === child.parentId)?.email || ''
          });
          continue;
        }
        if (child.parentId === master.id) continue; // 已在本母号下，不重复计数
        incoming++;
      }

      if (conflicts.length) {
        return sendJson(res, 409, {
          ok: false,
          error: '存在冲突项，本次未做任何修改',
          capacity: slotsNow.capacity,
          slots: slotsNow,
          conflicts
        });
      }
      if (role !== 'master') {
        await patchAccount(master.id, { role: 'master', capacity: capOf(master) });
      }
      const groupKey = groupKeyOf(master, 'master');
      let adopted = 0;
      for (const cid of childIds) {
        const child = all.find((a) => a.id === cid);
        if (child.parentId === master.id) continue;
        const saved = await patchAccount(cid, {
          role: 'child',
          parentId: master.id,
          parentEmail: master.email,
          groupKey
        });
        if (saved) adopted++;
      }
      const after = snapshotAccounts(0);
      const slots = slotsFor(after.find((a) => a.id === master.id) || master, after);
      logger.info(`挂载子号: ${master.email} +${adopted}（${slots.used}/${slots.capacity}）`);
      return sendJson(res, 200, { ok: true, adopted, slots });
    }

    /* ---------------- Roxy 现有窗口列表 & 母号容器按窗口名指定绑定 ---------------- */
    if (method === 'GET' && p === '/api/roxy/windows') {
      const q = String(url.searchParams.get('q') || '').trim();
      const useRoxy = Boolean(config.roxy?.baseUrl && config.roxy?.apiKey);
      const fbMod = await import(useRoxy ? './roxy.js' : './adspower.js');
      if (!fbMod.adsConfigured()) {
        return sendJson(res, 400, { ok: false, error: '未配置 Roxy / 指纹浏览器 API 地址与 Key，请先前往「设置」填写' });
      }
      const windows = await fbMod.adsListProfiles({ q });
      const allAccs = listAccounts();
      const byDir = new Map();
      for (const a of allAccs) {
        if (a.childrenProfileId) byDir.set(String(a.childrenProfileId), { id: a.id, email: a.email, kind: 'container' });
        else if (a.adsProfileId) byDir.set(String(a.adsProfileId), { id: a.id, email: a.email, kind: 'personal' });
      }
      return sendJson(res, 200, {
        ok: true,
        provider: useRoxy ? 'roxy' : 'adspower',
        windows: windows.map((w) => ({
          ...w,
          boundTo: byDir.get(w.dirId) || null
        }))
      });
    }

    const mBindContainer = p.match(/^\/api\/accounts\/([0-9a-f]+)\/bind-container$/);
    if (mBindContainer && method === 'POST') {
      const master = getAccount(mBindContainer[1]);
      if (!master) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      if (master.parentId || master.role === 'child') {
        return sendJson(res, 400, { ok: false, error: '只有母号可以绑定子号容器窗口' });
      }
      const body = await readBody(req).catch(() => ({}));
      const sessionKey = `container:${master.id}`;

      const detachOldContainer = async (nextDirId = '') => {
        const cur = liveSessions.get(sessionKey);
        if (cur && (!nextDirId || cur.adsRuntime?.profileId !== nextDirId)) {
          // 仅断开本机 CDP 句柄，绝不关闭用户在 Roxy 里开着的浏览器窗口
          try { await cur.context?.browser?.()?.close?.(); } catch { /* ignore */ }
          liveSessions.delete(sessionKey);
        }
      };

      if (body.clear === true) {
        await detachOldContainer('');
        await patchAccount(master.id, {
          childrenProfileId: '',
          childrenProfileName: '',
          childrenProfileCustom: false,
          containerJar: []
        });
        await addHistory(master.id, { action: 'unbind-container', ok: true, detail: '已解除 Roxy 子号容器窗口绑定' });
        runner.emit('accounts', listAccounts());
        return sendJson(res, 200, { ok: true, cleared: true });
      }

      const wantDirId = String(body.dirId || '').trim();
      const wantName = String(body.windowName || '').trim();
      if (!wantDirId && !wantName) {
        return sendJson(res, 400, { ok: false, error: '请选择或输入要绑定的 Roxy 浏览器窗口名称' });
      }

      const useRoxy = Boolean(config.roxy?.baseUrl && config.roxy?.apiKey);
      const fbMod = await import(useRoxy ? './roxy.js' : './adspower.js');
      let windows = [];
      if (fbMod.adsConfigured()) {
        windows = await fbMod.adsListProfiles().catch(() => []);
      }

      let hit = null;
      if (wantDirId) {
        hit = windows.find((w) => w.dirId === wantDirId) || { dirId: wantDirId, windowName: wantName || wantDirId };
      } else {
        const lower = wantName.toLowerCase();
        const exact = windows.filter((w) => w.windowName.trim().toLowerCase() === lower);
        if (exact.length === 1) {
          hit = exact[0];
        } else if (exact.length > 1) {
          return sendJson(res, 400, {
            ok: false,
            error: `Roxy 中存在 ${exact.length} 个同名窗口「${wantName}」，请在列表里点击具体那一条`,
            matches: exact.slice(0, 15)
          });
        } else {
          const fuzzy = windows.filter((w) => w.windowName.toLowerCase().includes(lower));
          if (fuzzy.length === 1) {
            hit = fuzzy[0];
          } else if (fuzzy.length > 1) {
            return sendJson(res, 400, {
              ok: false,
              error: `名称「${wantName}」匹配到 ${fuzzy.length} 个窗口，请在下方列表点选具体窗口`,
              matches: fuzzy.slice(0, 15)
            });
          } else {
            return sendJson(res, 404, { ok: false, error: `Roxy 中找不到名称匹配「${wantName}」的浏览器窗口` });
          }
        }
      }

      await detachOldContainer(hit.dirId);
      await patchAccount(master.id, {
        childrenProfileId: hit.dirId,
        childrenProfileName: hit.windowName || '',
        childrenProfileCustom: true
      });
      const bindDetail = `绑定 Roxy 容器窗口：${hit.windowName || hit.dirId} (${hit.dirId})`;
      await addHistory(master.id, { action: 'bind-container', ok: true, detail: bindDetail });
      logger.info(`[${master.email}] ${bindDetail}`);

      let job = null;
      if (body.syncNow !== false) {
        try {
          job = runner.submit({ accountId: master.id, action: 'childenv' });
        } catch (e) {
          if (e && e.code === 'DUPLICATE_JOB') job = { id: e.existingJobId, duplicate: true };
        }
      }
      runner.emit('accounts', listAccounts());
      return sendJson(res, 200, {
        ok: true,
        dirId: hit.dirId,
        windowName: hit.windowName || '',
        syncQueued: Boolean(job),
        job
      });
    }

    const mRelease = p.match(/^\/api\/accounts\/([0-9a-f]+)\/release$/);
    if (mRelease && method === 'POST') {
      const body = await readBody(req);
      const all = snapshotAccounts(0);
      const master = all.find((a) => a.id === mRelease[1]) || getAccount(mRelease[1]);
      if (!master) return sendJson(res, 404, { ok: false, error: '账号不存在' });

      const childIds = toIdList(body.childIds);
      if (!childIds.length) return sendJson(res, 400, { ok: false, error: 'childIds 不能为空' });

      const mine = new Set(childrenOf(all, master.id).map((a) => a.id));
      const targets = childIds.filter((cid) => mine.has(cid));
      let released = 0;
      for (const cid of targets) {
        const saved = await patchAccount(cid, {
          role: 'standalone',
          parentId: '',
          parentEmail: '',
          groupKey: ''
        });
        if (saved) released++;
      }
      const after = snapshotAccounts(0);
      const slots = slotsFor(after.find((a) => a.id === master.id) || master, after);
      const ignored = childIds.filter((cid) => !mine.has(cid));
      logger.info(`解除归属: ${master.email} -${released}（${slots.used}/${slots.capacity}）`);
      return sendJson(res, 200, {
        ok: true,
        released,
        slots,
        ...(ignored.length ? { ignored } : {})
      });
    }

    // 实时 TOTP 码：只回「码 + 剩余秒 + 模式」，绝不回密钥本身。
    // 客户端每 10 秒刷一次，用于在账号行上直接显示 2FA 验证码。
    const mTotp = p.match(/^\/api\/accounts\/([0-9a-f]+)\/totp$/);
    if (mTotp && method === 'GET') {
      const accT = getAccount(mTotp[1]);
      if (!accT) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      if (!accT.totp) return sendJson(res, 400, { ok: false, reason: 'no_totp' });
      try {
        const secret = secretFromUri(accT.totp);
        const info = describeTotp(secret);
        return sendJson(res, 200, {
          ok: true,
          code: info.code,
          remaining: info.remain,
          mode: info.mode,
          keylen: info.keylen,
          period: 30
        });
      } catch (e) {
        return sendJson(res, 400, { ok: false, reason: 'bad_secret', error: e.message });
      }
    }

    const mAction = p.match(/^\/api\/accounts\/([0-9a-f]+)\/([a-z-]+)$/);
    if (mAction && method === 'POST') {
      const [, id, action] = mAction;
      const acc = getAccount(id);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });

      /* 惰性入池执行点（单号动作）：同 /api/batch 的预分配语义——
         浏览器动作=资源消耗点，赶在入队前分配保证串行键正确 */
      if (ACTIONS.includes(action) && !['close', 'focus'].includes(action)
          && acc.role !== 'master' && !acc.poolContainerId) {
        try {
          const { assignChildToPool } = await import('./pool.js');
          const r = await assignChildToPool(acc.id);
          if (r.ok) logger.info(`[${acc.email}] 已预分配池容器 ${r.poolName}`);
        } catch (e) {
          logger.warn(`[${acc.email}] 池预分配异常（ensureSession 还有兜底）: ${String(e?.message || e).slice(0, 100)}`);
        }
      }

      if (action === 'focus') {
        const ok = await focusSession(sessionKeyOf(acc));
        return sendJson(res, 200, { ok, detail: ok ? '已置前' : '该账号没有运行中的窗口' });
      }
      if (action === 'proxy-check') {
        const parsed = acc.proxy ? parseProxy(acc.proxy) : null;
        if (!parsed) return sendJson(res, 400, { ok: false, error: '该账号未配置代理' });
        const geo = await checkProxyGeo(parsed, { timeoutMs: config.proxyCheckTimeoutMs });
        const chk = await checkProxy(parsed, { url: config.proxyCheckUrl, timeoutMs: config.proxyCheckTimeoutMs });
        const info = {
          ok: chk.ok,
          exitIp: chk.ip || geo.ip || '',
          country: geo.country || '',
          timezone: geo.timezone || '',
          ms: chk.ms,
          error: chk.error || geo.error || '',
          checkedAt: Date.now()
        };
        await patchAccount(id, { proxyInfo: info, proxyCountry: info.country || acc.proxyCountry || '' });
        return sendJson(res, 200, { ok: chk.ok, info });
      }
      if (action === 'fingerprint') {
        return sendJson(res, 200, { ok: true, fingerprint: fingerprintSummary(fingerprintFor(acc)) });
      }
      // 反重力 RT 手动登记（粘贴路径；自动路径是 agauth 动作走 OAuth 同意流）
      if (action === 'agy-token') {
        const body = await readBody(req).catch(() => ({}));
        const rt = String(body?.refreshToken || '').trim();
        if (rt.length < 20) return sendJson(res, 400, { ok: false, error: 'refresh_token 缺失或过短' });
        const prev = acc.agy || {};
        await patchAccount(id, { agy: { ...prev, refreshToken: rt, authorizedAt: Date.now(), state: prev.state || 'unknown' } });
        return sendJson(res, 200, { ok: true, detail: 'refresh token 已登记' });
      }
      if (!ACTIONS.includes(action)) return sendJson(res, 400, { ok: false, error: `未知动作 ${action}` });
      const body = await readBody(req).catch(() => ({}));
      let params = body.params || body || {};
      let targetAccountId = id;
      /* 操作即绑定：扫码台「解锁GCP」提交时带 owner（当前 cid 身份）。
         渠道身份操作 → 账号记到该渠道名下（未绑定才写；已绑其它渠道的不会被抢）。
         普通控制台提交不带 owner，不触发绑定。 */
      /* 操作即绑定：渠道账号在扫码台提交「解锁GCP」→ 账号记到该渠道名下（先到先得）。
         一律以登录账号为准（2026-12-14 改制）；非渠道角色调用不产生绑定。
         cid 视图下管理员代渠道提交 = 该渠道的操作，同样记账。 */
      if (action === 'gcpunlock') {
        const actor0 = actingUser(req, url);
        if (actor0.role === 'channel') await bindAccountToChannelUser(acc.id, actor0.id).catch(() => null);
      }
      if (action === 'family') {
        // 对单个子号直接调 family（邀请并加入）：自动重定向到所属母号并仅锁定该子号
        if (acc.role === 'child' && acc.parentId) {
          const master = getAccount(acc.parentId);
          if (!master || master.role !== 'master') {
            return sendJson(res, 400, { ok: false, error: '找不到该子号所属的母号，无法邀请并加入' });
          }
          const em = String(acc.email || '').trim().toLowerCase();
          if (!em) return sendJson(res, 400, { ok: false, error: '子号缺少邮箱' });
          targetAccountId = master.id;
          params = { ...params, childIds: [acc.id], invitees: [em], explicitInvitees: true };
        } else {
          const rawChildIds = Array.isArray(params.childIds) ? params.childIds : Array.isArray(body.childIds) ? body.childIds : null;
          const rawInvitees = Array.isArray(params.invitees) ? params.invitees : Array.isArray(body.invitees) ? body.invitees : null;
          if (rawChildIds) {
            const picked = [];
            const seenEmails = new Set();
            for (const cid of rawChildIds) {
              const child = getAccount(String(cid || ''));
              if (!child || child.role !== 'child' || child.parentId !== id) {
                return sendJson(res, 400, { ok: false, error: '所选账号包含不属于当前母号的子号，已取消邀请' });
              }
              const em = String(child.email || '').trim().toLowerCase();
              if (em && !seenEmails.has(em)) {
                seenEmails.add(em);
                picked.push(em);
              }
            }
            if (!picked.length) return sendJson(res, 400, { ok: false, error: '请先勾选要邀请并加入的子号' });
            params = { ...params, childIds: rawChildIds, invitees: picked, explicitInvitees: true };
          } else if (rawInvitees) {
            const picked = [...new Set(rawInvitees.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))];
            if (!picked.length) return sendJson(res, 400, { ok: false, error: '请先勾选要邀请并加入的子号' });
            params = { ...params, invitees: picked, explicitInvitees: true };
          } else if (params.explicitInvitees) {
            return sendJson(res, 400, { ok: false, error: '请先勾选要邀请并加入的子号' });
          }
        }
      }
      if (action === 'familyremove') {
        const toMemberSpec = (master, child) => {
          const refs = master?.inspect?.family?.memberRefs || [];
          const hit = refs.find(
            (r) => (r.email && sameGoogleAccount(r.email, child.email)) || (child.label && r.name === child.label)
          );
          return {
            childId: child.id,
            email: String(child.email || '').trim().toLowerCase(),
            name: hit?.name || child.label || child.email || '',
            href: hit?.href || ''
          };
        };
        if (acc.role === 'child' && acc.parentId) {
          const master = getAccount(acc.parentId);
          if (!master || master.role !== 'master') {
            return sendJson(res, 400, { ok: false, error: '找不到该子号所属的母号，无法踢出家庭组' });
          }
          targetAccountId = master.id;
          params = { ...params, childIds: [acc.id], members: [toMemberSpec(master, acc)] };
        } else if (acc.role === 'master') {
          const rawChildIds = Array.isArray(params.childIds) ? params.childIds : Array.isArray(body.childIds) ? body.childIds : null;
          if (rawChildIds) {
            const members = [];
            const seenChildIds = new Set();
            for (const cid of rawChildIds) {
              const child = getAccount(String(cid || ''));
              if (!child || child.role !== 'child' || child.parentId !== id) {
                return sendJson(res, 400, { ok: false, error: '所选账号包含不属于当前母号的子号，已取消踢出' });
              }
              if (!seenChildIds.has(child.id)) {
                seenChildIds.add(child.id);
                members.push(toMemberSpec(acc, child));
              }
            }
            if (!members.length) return sendJson(res, 400, { ok: false, error: '请先勾选要踢出家庭的子号' });
            params = { ...params, childIds: rawChildIds, members };
          }
        } else {
          return sendJson(res, 400, { ok: false, error: '踢出家庭仅支持母号或已归属的子号' });
        }
      }
      // 同账号同动作已有 queued/running 任务时，runner.submit 抛 DUPLICATE_JOB。
      // 这里必须转成 409 + existingJobId，而不是当 500 崩掉：调用方（客户端 / CLI / 脚本）
      // 要能区分「请求错了」和「已经在跑了」，界面据此提示、不再排第二条。
      let job;
      try {
        job = runner.submit({ accountId: targetAccountId, action, params });
      } catch (e) {
        if (e && e.code === 'DUPLICATE_JOB') {
          return sendJson(res, 409, { ok: false, error: e.message, existingJobId: e.existingJobId });
        }
        throw e;
      }
      return sendJson(res, 200, { ok: true, job });
    }

    /* ---------------- 批量 ---------------- */
    /* CPA（CLIProxyAPI）antigravity 凭证导出：勾选的账号 → 每号一个 auth JSON → zip。
       access_token 导出时用 RT 现刷（CPA antigravity 不自动刷 token，project 发现也靠活 token）；
       project_id 取 agprobe 落盘的 agy.unlock.project。 */
    if (method === 'POST' && p === '/api/export-cpa') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids : [];
      const format = String(body.format || 'cpa');
      const targets = ids.length ? listAccounts({ ids }) : listAccounts({});
      const { refreshAccessToken } = await import('./google/antigravity.js');
      const { zipStore } = await import('./util/zip.js');
      const day = (t) => { const d = new Date(t); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
      const files = [];
      const skipped = [];
      for (const acc of targets) {
        const rt = acc.agy?.refreshToken;
        if (!rt) { skipped.push({ email: acc.email, reason: '无 refreshToken（未跑过授权）' }); continue; }
        /* 池化后与浏览器同出口：个人代理 → 池容器代理 → 旧母号代理（仅无池归属兼容）；
           否则 chainTunnel 拿 null exit 会直接失败（12-03/12-11 实证） */
        const effProxy = effectiveProxyOf(acc);
        const effAcc = !acc.proxy && effProxy ? { ...acc, proxy: effProxy } : acc;
        let accessToken = '', expired = '';
        try {
          const r = await refreshAccessToken(rt, effAcc, { timeoutMs: 12000 });
          if (r.ok) {
            accessToken = r.accessToken;
            expired = new Date(Date.now() + (r.expiresIn || 3600) * 1000).toISOString();
          } else if (r.rtRevoked) {
            /* RT 被吊销 = 掉授权：顺手打标（与 agprobe/agyquota 同一处口径），让筛选器能捞 */
            const prev = acc.agy || {};
            await patchAccount(acc.id, { agy: { ...prev, state: 'unauthorized', detail: '授权已失效（refresh_token 被 Google 吊销）——需重新跑授权' } });
          }
        } catch (e) {
          logger.dim(`[export-cpa] ${acc.email} token 刷新异常: ${String(e.message || e).slice(0, 80)}`);
        }
        if (!accessToken) { skipped.push({ email: acc.email, reason: 'access_token 刷新失败（RT 可能已死/被撤）' }); continue; }
        if (format === 'cpa-1') {
          /* cpa-1 业务包装格式（用户给的契约 2026-12-12）：plan/account/时间窗 外层 +
             auth_json 内层 token 包。register_location 用代理出口国（无代理信息默认 US）。 */
          const start = Date.now();
          const end = new Date(start); end.setMonth(end.getMonth() + 1);
          const doc = {
            plan: 'agy/pro',
            account: acc.email,
            register_location: acc.proxyInfo?.country || 'US',
            register_time: day(acc.createdAt || start),
            plan_start_time: day(start),
            plan_end_time: day(end.getTime()),
            auth_json: {
              auth_method: 'consumer',
              id_token_email: acc.email,
              token: {
                access_token: accessToken,
                refresh_token: rt,
                expiry: expired,
                token_type: 'Bearer'
              }
            },
            remark: 'Submitted via API'
          };
          files.push({ name: `cpa-1-${acc.email}.json`, content: JSON.stringify(doc, null, 2) });
        } else {
          const auth = { type: 'antigravity', email: acc.email, access_token: accessToken, refresh_token: rt };
          if (expired) auth.expired = expired;
          const project = acc.agy?.unlock?.project;
          if (project) auth.project_id = project;
          files.push({ name: `antigravity-${acc.email}.json`, content: JSON.stringify(auth, null, 2) });
        }
      }
      if (!files.length) return sendJson(res, 400, { ok: false, error: '没有可导出的账号', skipped });
      /* 单文件不压 zip——直接返原文，前端直存 .json（用户裁决 2026-12-05：
         就一个文件还套层压缩包，徒增一道解压工序） */
      if (files.length === 1) {
        return sendJson(res, 200, {
          ok: true,
          file: { name: files[0].name, content: files[0].content },
          count: 1,
          exported: files.map((f) => f.name),
          skipped
        });
      }
      const zip = zipStore(files);
      return sendJson(res, 200, {
        ok: true,
        zip: zip.toString('base64'),
        count: files.length,
        exported: files.map((f) => f.name),
        skipped
      });
    }

    if (method === 'POST' && p === '/api/batch') {
      const body = await readBody(req);
      const action = body.action;
      if (!ACTIONS.includes(action)) return sendJson(res, 400, { ok: false, error: `未知动作 ${action}` });
      const role = ROLE_SET.has(String(body.role || '').trim()) ? String(body.role).trim() : '';
      let targets = [];
      if (Array.isArray(body.ids) && body.ids.length) {
        targets = listAccounts({ ids: body.ids });
      } else if (role) {
        // store.js 新版支持 {role}；旧版不认就在本层兜底过滤
        try {
          targets = listAccounts({ status: body.status || undefined, q: body.q || undefined, role });
        } catch {
          targets = listAccounts({ status: body.status || undefined, q: body.q || undefined });
        }
      } else {
        targets = listAccounts({ status: body.status || undefined, q: body.q || undefined });
      }
      if (role) targets = filterByRole(targets, role);
      /* 惰性入池的执行点（2026-12-07 用户裁决）：导入不分配，但浏览器动作是资源消耗点——
         提交前把未入池的非母号账号预分配掉。必须赶在任务入队前：
         串行键在派发时按 poolContainerId 解析，未分配子号键为空会并发互踩同池窗口。 */
      if (!['close'].includes(action)) {
        const unpooled = targets.filter((a) => a.role !== 'master' && !a.poolContainerId);
        if (unpooled.length) {
          try {
            const { assignChildrenToPool } = await import('./pool.js');
            const rs = await assignChildrenToPool(unpooled.map((a) => a.id));
            const okCount = rs.filter((x) => x.ok).length;
            if (okCount) logger.info(`批量${action}: ${okCount}/${rs.length} 个未入池子号已预分配池容器`);
          } catch (e) {
            logger.warn(`批量${action}: 池预分配异常（任务继续，ensureSession 还有兜底）: ${String(e?.message || e).slice(0, 100)}`);
          }
        }
      }
      /* family 只能由母号发出，且只邀请明确选中的子号——绝不扩大成容器内全部子号。
         勾选子号 → 按母号分组，仅把选中的子号邮箱传入对应母号的 invitees；
         未勾子号且未传明确 invitees → 拒绝提交，避免误邀全容器。 */
      const familyInviteesByMaster = new Map();
      const familyRemoveByMaster = new Map();
      if (action === 'family') {
        const explicitManual = Array.isArray(body.invitees)
          ? [...new Set(body.invitees.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))]
          : [];
        const hasIds = Array.isArray(body.ids) && body.ids.length > 0;
        if (!hasIds && !explicitManual.length) {
          return sendJson(res, 400, { ok: false, error: '请先勾选要邀请的子号' });
        }
        const masters = [];
        const seenMasters = new Set();
        for (const acc of targets) {
          if (acc.parentId) {
            const master = getAccount(acc.parentId);
            if (!master || master.role !== 'master') continue;
            if (!seenMasters.has(master.id)) {
              seenMasters.add(master.id);
              masters.push(master);
            }
            const em = String(acc.email || '').trim().toLowerCase();
            if (em) {
              if (!familyInviteesByMaster.has(master.id)) familyInviteesByMaster.set(master.id, new Set());
              familyInviteesByMaster.get(master.id).add(em);
            }
          } else if (acc.role === 'master' && explicitManual.length) {
            if (!seenMasters.has(acc.id)) {
              seenMasters.add(acc.id);
              masters.push(acc);
            }
            if (!familyInviteesByMaster.has(acc.id)) familyInviteesByMaster.set(acc.id, new Set());
            explicitManual.forEach((em) => familyInviteesByMaster.get(acc.id).add(em));
          }
        }
        targets = masters.filter((m) => (familyInviteesByMaster.get(m.id)?.size || 0) > 0);
        if (!targets.length) {
          return sendJson(res, 400, { ok: false, error: '请先勾选要邀请的子号（不会默认邀请容器内全部子号）' });
        }
      }
      if (action === 'familyremove') {
        const hasIds = Array.isArray(body.ids) && body.ids.length > 0;
        if (!hasIds) {
          return sendJson(res, 400, { ok: false, error: '请先勾选要踢出家庭的子号（为防误伤不会默认踢出全部子号）' });
        }
        const masters = [];
        const seenMasters = new Set();
        const seenChildren = new Set();
        for (const acc of targets) {
          if (acc.role !== 'child' || !acc.parentId || seenChildren.has(acc.id)) continue;
          const master = getAccount(acc.parentId);
          if (!master || master.role !== 'master') continue;
          seenChildren.add(acc.id);
          if (!seenMasters.has(master.id)) {
            seenMasters.add(master.id);
            masters.push(master);
          }
          const refs = master.inspect?.family?.memberRefs || [];
          const hit = refs.find(
            (r) => (r.email && sameGoogleAccount(r.email, acc.email)) || (acc.label && r.name === acc.label)
          );
          if (!familyRemoveByMaster.has(master.id)) familyRemoveByMaster.set(master.id, []);
          familyRemoveByMaster.get(master.id).push({
            childId: acc.id,
            email: String(acc.email || '').trim().toLowerCase(),
            name: hit?.name || acc.label || acc.email || '',
            href: hit?.href || ''
          });
        }
        targets = masters.filter((m) => (familyRemoveByMaster.get(m.id)?.length || 0) > 0);
        if (!targets.length) {
          return sendJson(res, 400, { ok: false, error: '请先勾选要踢出家庭的子号' });
        }
      }
      if (body.limit) targets = targets.slice(0, Number(body.limit));
      /* 批次分阶段链（2026-12-14 用户裁决）：params.chainSteps=[后续动作...] →
         全批打一个 chain.batch——runner 等本阶段全部落定才齐推下一阶段，
         不再是单号连跑多棒的 params.then。 */
      const chainSteps = Array.isArray(body.params?.chainSteps)
        ? body.params.chainSteps.filter((a) => ACTIONS.includes(a))
        : [];
      const batchId = chainSteps.length
        ? `b${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`
        : '';
      const chainParam = batchId ? { chain: { batch: batchId, steps: [action, ...chainSteps], step: 0 } } : {};
      // 逐个入队：某个账号已经有同动作在跑就跳过它，不能因为一条重复把整批打回。
      // 全部都被判重复时回 409（带 existingJobId），调用方据此提示「已经在跑了」。
      const jobs = [];
      const skipped = [];
      for (const acc of targets) {
        try {
          const taskParams =
            action === 'family'
              ? { ...(body.params || {}), invitees: [...(familyInviteesByMaster.get(acc.id) || [])], explicitInvitees: true, ...chainParam }
              : action === 'familyremove'
                ? { ...(body.params || {}), members: familyRemoveByMaster.get(acc.id) || [], ...chainParam }
                : { invitees: body.invitees || [], ...(body.params || {}), ...chainParam };
          delete taskParams.chainSteps;
          jobs.push(runner.submit({ accountId: acc.id, action, params: taskParams }));
        } catch (e) {
          if (e && e.code === 'DUPLICATE_JOB') {
            skipped.push({ accountId: acc.id, existingJobId: e.existingJobId, reason: e.message });
            continue;
          }
          throw e;
        }
      }
      logger.info(`批量${action}${role ? `[${role}]` : ''}: 排队 ${jobs.length} 个任务${skipped.length ? `，跳过 ${skipped.length} 个重复` : ''}`);
      if (!jobs.length && skipped.length) {
        return sendJson(res, 409, {
          ok: false,
          error: `全部 ${skipped.length} 个账号已有相同的 ${action} 任务在排队/执行中`,
          existingJobId: skipped[0].existingJobId,
          skipped
        });
      }
      return sendJson(res, 200, { ok: true, queued: jobs.length, skipped: skipped.length, jobs, skippedInfo: skipped });
    }

    if (method === 'POST' && p === '/api/proxies/check') {
      const body = await readBody(req);
      const targets = listAccounts(body.ids ? { ids: body.ids } : {});
      const results = [];
      for (const acc of targets) {
        if (!acc.proxy) {
          results.push({ id: acc.id, email: acc.email, ok: false, error: '未配置代理' });
          continue;
        }
        const parsed = parseProxy(acc.proxy);
        const chk = await checkProxy(parsed, { url: config.proxyCheckUrl, timeoutMs: config.proxyCheckTimeoutMs });
        const geo = chk.ok ? await checkProxyGeo(parsed, { timeoutMs: config.proxyCheckTimeoutMs }) : { ok: false };
        const info = {
          ok: chk.ok,
          exitIp: chk.ip || '',
          country: geo.country || '',
          timezone: geo.timezone || '',
          ms: chk.ms,
          error: chk.error || '',
          checkedAt: Date.now()
        };
        await patchAccount(acc.id, { proxyInfo: info, proxyCountry: info.country || acc.proxyCountry || '' });
        results.push({ id: acc.id, email: acc.email, ...info });
      }
      return sendJson(res, 200, { ok: true, results });
    }

    if (method === 'POST' && p === '/api/stop-all') {
      const n = await runner.stopAll();
      return sendJson(res, 200, { ok: true, closed: n });
    }

    if (method === 'GET' && p === '/api/jobs') {
      return sendJson(res, 200, { ok: true, jobs: runner.jobList(80), runtime: runner.stats() });
    }

    if (method === 'GET' && p === '/api/logs') {
      return sendJson(res, 200, { ok: true, logs: logs(400) });
    }

    /* ---------------- 配置 ---------------- */
    if (method === 'GET' && p === '/api/config') {
      /* 明文口令不下发：auth.adminPassword 只回 masked（是否已设），
         它是首启自举凭据，任何登录用户都不该从浏览器里读到别人的口令。 */
      const safe = safeConfig();
      return sendJson(res, 200, {
        ok: true,
        config: safe,
        meta: {
          chromeMajor: chromeMajor(),
          node: process.version,
          platform: process.platform,
          liveSessions: liveSessions.size,
          statusLabels: STATUS,
          actions: ACTIONS,
          autoProbe: autoProbeState, // 自动化页状态行：上次巡检时间+计数
          autoAssign: autoAssignState // 母号自动拉子号：上次分配计数
        }
      });
    }

    if (method === 'PATCH' && p === '/api/config') {
      const body = await readBody(req);
      // 顶层标量/字符串：只认白名单里的键
      const allow = [
        'headless',
        'browserMode',
        'maxConcurrentInstances',
        'launchStaggerMs',
        'keepBrowserOpenOnError',
        'stateSaveAfterTask',
        'proxyCheckUrl',
        'attachEndpoint',
        'locale'
      ];
      const patch = {};
      for (const k of allow) if (k in body) patch[k] = body[k];
      // 整对象：深合并交给 saveConfig() 里的 deepMerge，这里只挡非对象值
      for (const k of ['login', 'family', 'payments', 'sms', 'proxy', 'warmup', 'fingerprint', 'webrtc', 'stealth', 'adspower', 'roxy', 'autoProbe', 'push', 'autoImport', 'autoAssign']) {
        if (body[k] && typeof body[k] === 'object' && !Array.isArray(body[k])) patch[k] = body[k];
      }
      /* auth = 首个超管自举凭据：只有超管能改（管理员改配置不涉及账号体系） */
      if (body.auth && typeof body.auth === 'object' && !Array.isArray(body.auth)) {
        if (req.user.role !== 'super') return sendJson(res, 403, { ok: false, error: '只有超级管理员能修改自举账号配置' });
        patch.auth = body.auth;
      }
      /* 掩码 = 用户没改这个密钥（GET 给的就是掩码）：删掉，deepMerge 保留库存值。
         清空输入框 → 空串 → 真的清掉。 */
      stripMaskedSecrets(patch);
      saveConfig(patch);
      reloadConfig();
      resetSmsBower();
      logger.info(`配置已更新: ${Object.keys(patch).join(', ')}`);
      return sendJson(res, 200, { ok: true, config: safeConfig() });
    }

    // Roxy 连通性探测（设置页「测试连通性」）：表单值优先——没保存也能测。
    // 表单里没填 / 还是掩码（GET 下发的那个）= 用已存的 key（unmaskField → undefined）
    if (method === 'POST' && p === '/api/roxy/probe') {
      const body = await readBody(req).catch(() => ({}));
      const { roxyProbe } = await import('./roxy.js');
      const r = await roxyProbe({ baseUrl: body.baseUrl, apiKey: unmaskField(body.apiKey) });
      return sendJson(res, 200, { ok: r.ok !== false, ...r });
    }

    /* ---------------- 系统账号（登录体系，2026-12-14） ----------------
     * 账号统一由后台添加，不开放注册。id 16 位字母数字，登录名=邮箱，密码创建时随机生成。
     * 权限（用户裁决）：
     *   super  全部
     *   admin  不能增删账号、不能改角色；可创建「渠道」账号、可改任意账号密码
     *   channel 只扫码 + 导入（server 顶部 channelAllowed 已挡页面）
     * 列表不含哈希、也不含任何明文密码（2026-12-14 用户裁决取消「查看密码」；
     * 新密码只在创建/重置的响应里一次性回传）。 */
    const usersList = () => {
      const stat = channelUserStats();
      return listUsers().map((u) => (u.role === 'channel' ? { ...u, ...(stat[u.id] || {}) } : u));
    };
    if (method === 'GET' && p === '/api/users') {
      if (!can(req.user, 'users.read')) return sendJson(res, 403, { ok: false, error: '无权查看账号列表' });
      return sendJson(res, 200, { ok: true, users: usersList(), roles: USER_ROLES.map((r) => ({ id: r, label: ROLE_LABEL[r] })) });
    }
    if (method === 'POST' && p === '/api/users') {
      const body = await readBody(req).catch(() => ({}));
      const role = String(body.role || 'channel');
      if (!USER_ROLES.includes(role)) return sendJson(res, 400, { ok: false, error: '角色不合法' });
      /* 谁能建谁：超管可建任意角色；管理员只能建渠道账号（用户裁决） */
      if (role === 'channel' ? !can(req.user, 'users.create.channel') : req.user.role !== 'super') {
        return sendJson(res, 403, { ok: false, error: '无权创建该角色的账号' });
      }
      const r = await createUser({ email: body.email, role, createdBy: req.user.id, password: body.password });
      if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
      logger.info(`新建系统账号 ${r.user.email}（${ROLE_LABEL[role]}）by ${req.user.email}`);
      /* 密码仅在此响应里回传一次（前端创建表单已自带密码，此字段供其它调用方/兼容用） */
      return sendJson(res, 200, { ok: true, user: r.user, password: r.password });
    }
    const mUser = p.match(/^\/api\/users\/([A-Za-z0-9]{16})$/);
    if (mUser && method === 'PATCH') {
      const body = await readBody(req).catch(() => ({}));
      const target = getUser(mUser[1]);
      if (!target) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      if (body.role !== undefined) {
        if (!can(req.user, 'users.role.change')) return sendJson(res, 403, { ok: false, error: '无权修改角色' });
        if (!USER_ROLES.includes(String(body.role))) return sendJson(res, 400, { ok: false, error: '角色不合法' });
        await setUserRole(target.id, String(body.role));
      }
      if (body.password !== undefined) {
        /* 改密码：超管/管理员可改任意人；本人也可以改自己的 */
        const self = target.id === req.user.id;
        if (!self && !can(req.user, 'users.password.change')) return sendJson(res, 403, { ok: false, error: '无权修改该账号密码' });
        const r = await setUserPassword(target.id, String(body.password || ''));
        if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
        return sendJson(res, 200, { ok: true, user: getUser(target.id), password: r.password });
      }
      return sendJson(res, 200, { ok: true, user: getUser(target.id) });
    }
    if (mUser && method === 'POST' && p.endsWith('/password')) {
      /* 兼容形态：POST /api/users/:id/password（上面 PATCH 也支持） */
      const body = await readBody(req).catch(() => ({}));
      const target = getUser(mUser[1]);
      if (!target) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      const self = target.id === req.user.id;
      if (!self && !can(req.user, 'users.password.change')) return sendJson(res, 403, { ok: false, error: '无权修改该账号密码' });
      const r = await setUserPassword(target.id, String(body.password || ''));
      if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
      return sendJson(res, 200, { ok: true, user: r.user, password: r.password });
    }
    if (mUser && method === 'DELETE') {
      if (!can(req.user, 'users.delete')) return sendJson(res, 403, { ok: false, error: '无权删除账号' });
      if (mUser[1] === req.user.id) return sendJson(res, 400, { ok: false, error: '不能删除当前登录的账号' });
      const removed = await removeUser(mUser[1]);
      if (!removed) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      return sendJson(res, 200, { ok: true });
    }

    /* ---------------- 渠道（按系统账号聚合，2026-12-14 改制） ----------------
     * 渠道 = role=channel 的系统账号；旧 db.channels 键与扫码身份 laos/bt/other 已作废。
     * 渠道页只显示渠道账号及其名下账号数/扫码数；账号归属一律用 channelUserId（=渠道账号 id）。 */
    if (method === 'GET' && p === '/api/channels') {
      return sendJson(res, 200, { ok: true, overview: channelOverview(), channels: listChannelUsers() });
    }
    if (method === 'GET' && p === '/api/channels/mine') {
      /* 渠道角色自己的名下账号（扫码台导入页用；超管/管理员返回全量候选） */
      return sendJson(res, 200, { ok: true, overview: channelOverview(), channels: listChannelUsers() });
    }
    /* 渠道扫码按日统计（2026-12-14）：?from=YYYY-MM-DD&to=YYYY-MM-DD，UTC+8 日历日、含两端。
       缺省=今天。渠道角色只看自己那一行（不泄露他人扫码量），超管/管理员看全量。 */
    if (method === 'GET' && p === '/api/channels/scans') {
      const from = String(url.searchParams.get('from') || '').trim();
      const to = String(url.searchParams.get('to') || '').trim();
      const r = channelScanDaily({ from, to });
      if (req.user.role === 'channel') {
        const mine = r.channels.filter((c) => c.id === req.user.id);
        return sendJson(res, 200, {
          ok: true,
          ...r,
          days: r.days.map((d) => ({
            ...d,
            byChannel: d.byChannel.filter((c) => c.id === req.user.id),
            total: d.byChannel.filter((c) => c.id === req.user.id).reduce((n, c) => n + c.count, 0)
          })),
          channels: mine,
          total: mine.reduce((n, c) => n + c.total, 0)
        });
      }
      return sendJson(res, 200, { ok: true, ...r });
    }

    /* ---------------- 账号推送（2026-12-14）：凭证推到外部号池 ---------------- */
    // 目标清单（token 不外发，只透 tokenSet）
    if (method === 'GET' && p === '/api/push/targets') {
      const { pushTargets } = await import('./push.js');
      return sendJson(res, 200, { ok: true, targets: pushTargets() });
    }

    // 推送目标连通性探测：表单值优先——没保存也能测。
    // 表单 token 留空/是掩码 = 用该目标已存的 token
    if (method === 'POST' && p === '/api/push/probe') {
      const body = await readBody(req).catch(() => ({}));
      const { pushProbe } = await import('./push.js');
      const type = body.type || 'matrixrouter';
      const token = unmaskField(body.token) ?? String(config.push?.targets?.[type]?.token || '');
      const r = await pushProbe({ type, baseUrl: body.baseUrl, token });
      return sendJson(res, 200, { ok: r.ok !== false, ...r });
    }

    // 推送执行：勾选账号 → 逐号调目标导入接口（去重/失败分类在 push.js）
    if (method === 'POST' && p === '/api/push') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.filter(Boolean) : [];
      if (!ids.length) return sendJson(res, 400, { ok: false, error: '请先勾选要推送的账号' });
      const accounts = listAccounts({ ids });
      const { pushAccounts } = await import('./push.js');
      const r = await pushAccounts(String(body.target || 'matrixrouter'), accounts, { format: body.format, proxyMode: body.proxyMode || 'keep' });
      if (!r.ok) return sendJson(res, 400, r);
      logger.info(`账号推送 ${r.target}: 入库 ${r.pushed} · 已存在 ${r.duplicate} · 失败 ${r.failed}${r.aborted ? ' · 中途停推' : ''}`);
      runner.emit('accounts', listAccounts());
      return sendJson(res, 200, r);
    }

    // 接码平台连通性探测：只查余额，不取号、不花钱
    if (method === 'POST' && p === '/api/sms/balance') {
      const body = await readBody(req).catch(() => ({}));
      const cli = new SmsBower({
        apiKey: unmaskField(body.apiKey),
        baseUrl: body.baseUrl || undefined,
        service: body.service || undefined,
        country: body.country ?? undefined
      });
      try {
        const balance = await cli.balance();
        return sendJson(res, 200, { ok: true, balance });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e.code || e.message, detail: e.message });
      }
    }

    // 国家 / 服务目录：拉一次落盘缓存，?refresh=1 强制刷新
    // POST 版本用「表单里填的 key」去拉，避免用户还没保存就点刷新
    if (method === 'POST' && p === '/api/sms/countries') {
      const body = await readBody(req).catch(() => ({}));
      const cli = new SmsBower({
        apiKey: unmaskField(body.apiKey),
        baseUrl: body.baseUrl || undefined,
        service: body.service || undefined,
        country: body.country ?? undefined
      });
      const r = await loadCountries({ client: cli, force: true });
      return sendJson(res, 200, { ok: Array.isArray(r.items) && r.items.length > 0, ...r });
    }
    if (method === 'GET' && p === '/api/sms/countries') {
      const q = new URL(req.url, 'http://127.0.0.1');
      const r = await loadCountries({ force: q.searchParams.get('refresh') === '1' });
      return sendJson(res, 200, { ok: Array.isArray(r.items) && r.items.length > 0, ...r });
    }
    if (method === 'GET' && p === '/api/sms/services') {
      const q = new URL(req.url, 'http://127.0.0.1');
      const r = await loadServices({ force: q.searchParams.get('refresh') === '1' });
      return sendJson(res, 200, { ok: !r.error, ...r });
    }

    /* ---------------- 接码：手工流程（脱离自动化也能用） ---------------- */
    // 进程内维护「已购号码」，重启即空。只记运营信息，不落库。
    if (method === 'POST' && p === '/api/sms/number') {
      const body = await readBody(req).catch(() => ({}));
      const cli = new SmsBower({
        apiKey: unmaskField(body.apiKey),
        baseUrl: body.baseUrl || undefined,
        service: body.service || undefined,
        country: body.country ?? config.sms?.country ?? undefined
      });
      try {
        const got = await cli.getNumber({
          service: body.service || undefined,
          country: body.country ?? config.sms?.country ?? undefined,
          maxPrice: body.maxPrice
        });
        const rec = {
          id: got.id,
          phone: got.phone,
          country: body.country ?? config.sms?.country ?? null,
          service: body.service || '',
          at: Date.now(),
          lastState: 'waiting',
          lastCode: '',
          lastText: ''
        };
        smsActive.set(got.id, rec);
        logger.info(`接码取号 ${got.phone}（${rec.service || 'any'} / ${rec.country ?? '?'}）id=${got.id}`);
        return sendJson(res, 200, { ok: true, ...rec });
      } catch (e) {
        logger.warn(`接码取号失败: ${e.code || ''} ${e.message}`);
        return sendJson(res, 200, { ok: false, error: e.code || 'ERROR', detail: e.message });
      }
    }

    if (method === 'POST' && p === '/api/sms/status') {
      const body = await readBody(req).catch(() => ({}));
      const id = String(body.id || '');
      if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' });
      const cli = smsBower();
      try {
        const r = await cli.getStatus(id);
        // wait / retry / cancel / ok → waiting / expired / cancelled / code_received
        const map = { wait: 'waiting', retry: 'expired', cancel: 'cancelled', ok: 'code_received' };
        const state = map[r.state] || 'unknown';
        const code = r.code || r.lastCode || '';
        const rec = smsActive.get(id);
        if (rec) {
          rec.lastState = state;
          if (code) rec.lastCode = code;
          rec.lastText = r.raw || '';
        }
        if (state === 'cancelled') smsActive.delete(id);
        return sendJson(res, 200, { ok: true, id, state, code, raw: r.raw || '' });
      } catch (e) {
        return sendJson(res, 200, { ok: false, id, error: e.code || 'ERROR', detail: e.message });
      }
    }

    if (method === 'POST' && p === '/api/sms/finish') {
      const body = await readBody(req).catch(() => ({}));
      const id = String(body.id || '');
      const action = String(body.action || 'done');
      if (!id) return sendJson(res, 400, { ok: false, error: '缺少 id' });
      const cli = smsBower();
      try {
        let r;
        if (action === 'done') r = await cli.complete(id);
        else if (action === 'retry') r = await cli.retry(id);
        else r = await cli.cancel(id);
        if (action === 'done' || action === 'cancel') smsActive.delete(id);
        if (action === 'retry') {
          const rec = smsActive.get(id);
          if (rec) {
            rec.lastState = 'waiting';
            rec.lastCode = '';
          }
        }
        logger.dim(`接码 ${action} id=${id} → ${r.state}`);
        return sendJson(res, 200, { ok: true, id, action, state: r.state, raw: r.raw || '' });
      } catch (e) {
        logger.warn(`接码 ${action} 失败 id=${id}: ${e.message}`);
        return sendJson(res, 200, { ok: false, id, action, error: e.code || 'ERROR', detail: e.message });
      }
    }

    if (method === 'GET' && p === '/api/sms/active') {
      return sendJson(res, 200, { ok: true, items: [...smsActive.values()] });
    }

    if (method === 'GET' && p === '/api/health') {
      return sendJson(res, 200, {
        ok: true,
        uptime: process.uptime(),
        // liveSessions 是真实 Map 大小（诊断用，反映「表里挂着几条」）；
        // liveSessionsAlive 是其中判活通过的条数，两者不一致说明有死 session 待清理。
        liveSessions: liveSessions.size,
        liveSessionsAlive: countAliveSessions(),
        accounts: listAccounts().length,
        runtime: runner.stats()
      });
    }

    // 优雅退出：只接受本机 + 自定义头（挡住跨站表单直接 POST）
    if (method === 'POST' && p === '/api/shutdown') {
      const loopback = ['127.0.0.1', '::1', 'localhost'].includes(req.socket.remoteAddress?.replace('::ffff:', '') || '');
      if (!loopback || req.headers['x-sc-shutdown'] !== '1') {
        return sendJson(res, 403, { ok: false, error: '仅允许本机带 x-sc-shutdown 头调用' });
      }
      sendJson(res, 200, { ok: true, closing: true });
      logger.warn('收到退出请求，正在关闭所有实例');
      await runner.stopAll().catch(() => {});
      setTimeout(() => process.exit(0), 300);
      return;
    }

    sendJson(res, 404, { ok: false, error: `没有这个接口: ${method} ${p}` });
  } catch (e) {
    logger.error(`API 错误 ${method} ${p}: ${e.message}`);
    sendJson(res, 500, { ok: false, error: e.message });
  }
});

const PORT = Number(process.env.PORT || config.port || 8787);
const HOST = process.env.HOST || config.host || '127.0.0.1';

/* ---------------- 周期性反重力探测 + 死号自动清理 ----------------
   规则：config.autoProbe = {enabled:true(默认), intervalMin:60(默认), autoClean:true(默认)}
   - 每 intervalMin 分钟对所有**有 RT** 的子号/独立号/母号排 agprobe job
     （params.auto=true 标记自动任务；autoClean 时非母号命中死号口径即自动删除）
   - 走 runner.submit → 复用并行槽+去重+日志，探测队列在面板可见；
     runner.execute 完跑死号判定（runner.js maybeAutoClean）。
   - 死号口径与手动「清理死号」共用 store.deadReasonOf。
*/
let lastAutoProbe = 0;
let autoProbeRunning = false;
/* 自动化页状态行用：上次巡检结果计数（GET /api/config meta.autoProbe） */
const autoProbeState = { lastAt: 0, queued: 0, directDeleted: 0, kicked: 0, error: '' };
async function autoProbeSweep() {
  if (autoProbeRunning) return;
  autoProbeRunning = true;
  try {
    const autoCleanOn = config.autoProbe?.autoClean !== false;
    const all = listAccounts({});
    let directDeleted = 0, kicked = 0;
    /* 1) 死号清理路由（全体非母号，不只限有 RT 的）：
       - 有 parentId 且母号在 → 母号 familyremove（autoClean）：协议踢出家庭组
         后 job 完成钩子删除——不留幽灵成员占席位（踢出本身已把子号标死）
       - 无家庭归属 → 直接删 */
    if (autoCleanOn) {
      const dead = all.filter((a) => a.role !== 'master' && deadReasonOf(a));
      const byMaster = new Map();
      const direct = [];
      for (const d of dead) {
        const master = d.parentId ? getAccount(d.parentId) : null;
        if (master) (byMaster.get(d.parentId) || byMaster.set(d.parentId, []).get(d.parentId)).push(d);
        else direct.push(d);
      }
      for (const [mid, items] of byMaster) {
        try {
          runner.submit({
            accountId: mid, action: 'familyremove',
            params: { members: items.map((x) => ({ email: x.email, childId: x.id })), auto: true, autoClean: true }
          });
          kicked += items.length;
          logger.info(`自动清理：${items.length} 个死号子号经母号 ${getAccount(mid)?.email} 排入踢出家庭`);
        } catch { /* 该母号已有踢出任务在跑——下轮接着收 */ }
      }
      for (const d of direct) {
        /* 独立号有自有 Roxy 环境——真删前连带清窗（子号走池窗跳过） */
        if (d.role !== 'child') {
          await destroyAccountEnvs(d).catch((e) => logger.dim(`自动清理清窗失败: ${String(e?.message || e).slice(0, 100)}`));
        }
        await removeAccountsEx([d.id], {});
        directDeleted++;
        logger.info(`自动清理死号: ${d.email}（${deadReasonOf(d)}）`);
      }
      if (directDeleted || kicked) runner.emit('accounts', listAccounts());
    }
    /* 2) RT 周期探测：非死号有 RT 的排 agprobe（autoClean 钩子接住探测后新变死的） */
    let queued = 0;
    for (const acc of all.filter((a) => a.agy?.refreshToken && !deadReasonOf(a))) {
      try {
        runner.submit({ accountId: acc.id, action: 'agprobe', params: { auto: true, autoClean: autoCleanOn } });
        queued++;
      } catch { /* 已有同动作任务在跑/排队——跳过 */ }
    }
    if (queued || directDeleted || kicked) {
      logger.info(`周期反重力探测：入队 ${queued} 个 agprobe${directDeleted ? `，直删死号 ${directDeleted}` : ''}${kicked ? `，经母号踢出 ${kicked}` : ''}`);
    }
    Object.assign(autoProbeState, { lastAt: Date.now(), queued, directDeleted, kicked, error: '' });
    /* 自动化·母号自动拉子号（config.autoAssign，2026-12-14）：清理完即接力，
       自带 running 闸不阻塞本轮探测入队 */
    autoAssignSweep().catch((e) => logger.error(`自动拉子号异常: ${e.message}`));
  } catch (e) {
    logger.error(`周期反重力探测失败: ${e.message}`);
    Object.assign(autoProbeState, { lastAt: Date.now(), queued: 0, directDeleted: 0, kicked: 0, error: String(e.message || e).slice(0, 120) });
  } finally {
    autoProbeRunning = false;
    lastAutoProbe = Date.now();
  }
}
/* ---------------- 母号自动拉子号（挂在周期死号清理之后，2026-12-14） ----------------
   流程：找空闲母号 → 每母号分配 N 个子号「邀请并加入」→ 已进家庭的活跃账号推送号池。
   空闲母号 = 活着（分级测活）+ familysync 后 ≥1 空席 + 有可拉子号。
   分级测活：未过 GCP 解锁的母号只看掉登录（deadReasonOf 存量判定，不打探测）；
   已解锁的打反重力请求探测（ok 含 429 = 活）。 */
let autoAssignRunning = false;
const autoAssignState = { lastAt: 0, masters: 0, assigned: 0, pushed: 0, skipped: 0, error: '' };

async function autoAssignSweep() {
  if (autoAssignRunning) return;
  const cfg = config.autoAssign || {};
  if (!cfg.enabled) return;
  autoAssignRunning = true;
  try {
    const perMaster = Math.max(1, Math.min(5, Number(cfg.perMaster) || 1));
    const { probeAntigravityRequest } = await import('./google/antigravity.js');
    let masters = 0, assigned = 0, skipped = 0;

    for (const m of listAccounts({}).filter((a) => a.role === 'master' && !deadReasonOf(a))) {
      // 1) 分级测活
      if (agyUnlockedOf(m)) {
        const pr = await probeAntigravityRequest(m).catch((e) => ({ ok: false, detail: String(e.message || e) }));
        if (!pr.ok) {
          skipped++;
          logger.dim(`自动拉子号：母号 ${m.email} 反重力探测不通（${String(pr.detail || '').slice(0, 60)}），本轮跳过`);
          continue;
        }
      }
      // 2) 拉一次成员名单（开窗走 doFamilySync——池内账号没有独立窗，母号必有）
      const sync = await runner.doFamilySync(m, { params: {} }).catch((e) => ({ ok: false, detail: String(e.message || e) }));
      if (!sync.ok) {
        skipped++;
        logger.dim(`自动拉子号：母号 ${m.email} 成员同步失败（${String(sync.detail || '').slice(0, 60)}），本轮跳过`);
        continue;
      }
      const free = 5 - (sync.memberCount || 0) - (sync.invitations || []).length;
      if (free < 1) { skipped++; continue; } // 席位=成员+待处理邀请，邀请本身占位
      // 3) 挑子号：活的（存量判定不重查）+ 不在本母号家庭 + 未挂到别的活母号 + 已过 GCP 解锁
      const memberEmails = (sync.members || []).map((r) => String(r.email || '').toLowerCase()).filter(Boolean);
      const candidates = listAccounts({}).filter((c) => {
        if (c.role === 'master' || deadReasonOf(c)) return false;
        if (c.inviteState === 'joined') return false; // 已进家庭（任何母号）不拉
        if (c.parentId && c.parentId !== m.id && getAccount(c.parentId)) return false; // 挂别的活母号=有主，不抢
        if (memberEmails.some((em) => sameGoogleAccount(em, c.email))) return false;
        return agyUnlockedOf(c); // 与拉子号弹窗同闸
      });
      if (!candidates.length) { skipped++; continue; }
      const picks = candidates.slice(0, Math.min(perMaster, free));
      const groupKey = groupKeyOf(m, 'master');
      for (const c of picks) {
        if (c.parentId !== m.id) {
          await patchAccount(c.id, { role: 'child', parentId: m.id, parentEmail: m.email, groupKey });
        }
      }
      // 4) 邀请并加入：family 任务自带 autoAccept 接力（发完自动给子号排 familyaccept）
      try {
        runner.submit({ accountId: m.id, action: 'family', params: { invitees: picks.map((c) => c.email), auto: true } });
        masters++;
        assigned += picks.length;
        logger.info(`自动拉子号：${m.email} 空闲 ${free} 席 → 拉入 ${picks.map((c) => c.email).join('、')}`);
      } catch {
        skipped++; // 该母号已有家庭任务在跑——下轮再分
      }
    }

    /* 5) 收尾推送：所有已进家庭的活跃账号推号池（本轮新拉的要下一轮才会出现在
       joined 名单里——推送目标侧本就按邮箱去重，重复推无副作用） */
    let pushed = 0;
    const { pushAccounts, pushTargets } = await import('./push.js');
    const want = cfg.pushTarget || 'all';
    const targets = (pushTargets() || []).filter((t) => t.enabled && t.tokenSet && (want === 'all' || t.id === want));
    const pushable = listAccounts({}).filter(
      (a) => !deadReasonOf(a) && a.agy?.refreshToken && (a.role === 'master' || a.inviteState === 'joined')
    );
    for (const t of targets) {
      const r = await pushAccounts(t.id, pushable, { proxyMode: 'keep' }).catch((e) => ({ ok: false, error: String(e.message || e) }));
      if (r.ok) {
        pushed += r.pushed || 0;
        if (r.pushed || r.failed) logger.info(`自动拉子号·推送 ${t.id}: 入库 ${r.pushed} · 已存在 ${r.duplicate} · 失败 ${r.failed}`);
      } else {
        logger.warn(`自动拉子号·推送 ${t.id} 失败: ${r.error}`);
      }
    }
    Object.assign(autoAssignState, { lastAt: Date.now(), masters, assigned, pushed, skipped, error: '' });
    if (assigned || pushed) runner.emit('accounts', listAccounts());
    if (masters || pushed) logger.ok(`自动拉子号本轮：${masters} 个母号各分 ${perMaster} 席（共拉 ${assigned}），推送入库 ${pushed}`);
  } catch (e) {
    Object.assign(autoAssignState, { lastAt: Date.now(), masters: 0, assigned: 0, pushed: 0, skipped: 0, error: String(e.message || e).slice(0, 120) });
    logger.error(`自动拉子号失败: ${e.message}`);
  } finally {
    autoAssignRunning = false;
  }
}

const AUTO_PROBE_TICK_MS = 60 * 1000;
setInterval(() => {
  const ap = config.autoProbe || {};
  if (ap.enabled === false) return;
  const intervalMs = Math.max(5, Number(ap.intervalMin) || 60) * 60 * 1000;
  if (Date.now() - lastAutoProbe < intervalMs) return;
  autoProbeSweep();
}, AUTO_PROBE_TICK_MS).unref();

server.listen(PORT, HOST, async () => {
  logger.ok(`Foogle 控制台: http://${HOST}:${PORT}`);
  logger.dim(`配置: ${abs('config/settings.json')}`);
  logger.dim(`账号: ${listAccounts().length} 个 | Chrome 主版本: ${chromeMajor()}`);
  /* 首个超级管理员自举（2026-12-14 用户裁决：启动自动建 + 日志打印密码一次）。
     凭据优先级：FOOGLE_ADMIN_EMAIL/PASSWORD 环境变量 > config.auth.adminEmail/adminPassword
     （config/settings.json，已 gitignore）> 默认邮箱 / 随机密码。库里有任何系统账号就跳过。 */
  try {
    const boot = await ensureBootstrapAdmin();
    if (boot) {
      const pwFrom = boot.source.password;
      logger.warn('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
      logger.warn(`已创建首个超级管理员：${boot.user.email}`);
      if (pwFrom === 'random') {
        logger.warn(`初始密码：${boot.password}`);
        logger.warn('（随机生成，只显示这一次，请立即登录后修改；'
          + '也可在 config/settings.json 填 auth.adminEmail / auth.adminPassword 复现）');
      } else {
        logger.warn(`初始密码：取自${pwFrom === 'env' ? '环境变量 FOOGLE_ADMIN_PASSWORD' : '配置文件 auth.adminPassword'}`);
      }
      logger.warn('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    }
  } catch (e) {
    logger.error(`系统账号自举失败: ${e?.message || e}`);
  }
});

async function shutdown(sig) {
  logger.warn(`收到 ${sig}，正在关闭所有实例`);
  try {
    await runner.stopAll();
  } catch {
    /* ignore */
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => logger.error(`未处理的 Promise 拒绝: ${e?.message || e}`));
process.on('uncaughtException', (e) => logger.error(`未捕获异常: ${e?.stack || e}`));
