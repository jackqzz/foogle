import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, abs, saveConfig, reloadConfig, ensureRuntimeDirs, bootstrapSettings } from './config.js';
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
, getPoolContainer } from './store.js';
import { runner, ACTIONS } from './runner.js';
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
  ensureChildrenEnv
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

function readBody(req, limit = 8 * 1024 * 1024) {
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
          lastAuthStats: acc.agy.lastAuthStats || null
        }
      : null,
    // 人机检测档案：{state:'ok'|'dead'|'unknown', reason, detail, checkedAt}
    // 仅子号有值；dead = 登录撞人机挑战判死，DEAD_GATE 拒一切凭据动作
    screen: acc.screen || null,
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

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const p = url.pathname;
  const method = req.method.toUpperCase();

  try {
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
        q: url.searchParams.get('q') || undefined
      };
      const treeMode = ['1', 'true', 'yes'].includes(
        String(url.searchParams.get('tree') || '').toLowerCase()
      );

      /* ------- 母子树视图（不传 tree 时下面的扁平响应完全不变） ------- */
      if (treeMode) {
        const all = snapshotAccounts(0);
        const matched = new Set(listAccounts(filter).map((a) => a.id));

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
          const kids = selfMatched ? kidsAll : kidsAll.filter((k) => matched.has(k.id));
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
      const result = await importAccounts(body.text, body.defaults || {}, { dryRun, mastersOnly: body.mastersOnly === true });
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
      // 导入不筛号：用户自证导入的都是活号；运行中撞人机会被 markScreenFromLogin 判死。
      return sendJson(res, 200, { ok: true, ...normalizeImportResult(result, dryRun), proxyAssign, childStorage });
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
      const result = await importAccounts(line, { role: 'child', parentEmail: master.email });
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
      /* 池化补丁（2026-12-07）：poolContainerId 在身的子号走池容器出口，
         自己的 proxy 同样是死重，一并回收；分配侧同步排除。 */
      for (const acc of all) {
        if (!(acc.role === 'child' && (acc.parentId || acc.poolContainerId) && acc.proxy)) continue;
        const px = pool0.find((x) => x.url === acc.proxy);
        if (px && (await unassignProxy(px.id, acc.id))) out.reclaimed++;
      }
      const accounts = all.filter((a) => !a.proxy && !(a.role === 'child' && (a.parentId || a.poolContainerId)));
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

    if (method === 'POST' && p === '/api/accounts/delete') {
      const body = await readBody(req);
      const ids = Array.isArray(body.ids) ? body.ids : [body.id].filter(Boolean);
      const n = await removeAccounts(ids);
      return sendJson(res, 200, { ok: true, removed: n });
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
      const lines = listAccounts(filter).map(
        (a) => `${a.email}----${f(a.password)}----${f(a.recovery)}----${f(a.totp)}----${f(a.agy?.refreshToken)}`
      );
      return sendJson(res, 200, { ok: true, text: lines.join('\n'), count: lines.length });
    }

    /* QR 查看页（2026-12-10 用户裁决）：独立页面而非列表内嵌——大图 + 保鲜倒计时 + 到期自动刷新 */
    const mQrView = p.match(/^\/qr\/([0-9a-f]+)$/);
    if (mQrView && method === 'GET') {
      const acc = getAccount(mQrView[1]);
      const qrFile = `${process.cwd()}/data/qr/${mQrView[1]}.png`;
      if (!acc || !fs.existsSync(qrFile)) {
        res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<meta charset="utf-8"><body style="font-family:sans-serif;text-align:center;padding:60px">暂无 QR 截图——先跑 shellunlock 出图</body>');
      }
      const mtime = fs.statSync(qrFile).mtimeMs;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(`<!doctype html><meta charset="utf-8"><title>QR 验证 - ${acc.email}</title>
<body style="margin:0;font-family:sans-serif;background:#0d1117;color:#e6edf3;display:flex;flex-direction:column;align-items:center;min-height:100vh;padding-top:36px">
<h2 style="margin:0 0 6px">${acc.email}</h2>
<div style="color:#8b949e;font-size:14px;margin-bottom:14px">GCP 验证 QR · 有效期 3 分钟 · 每 ~170s 自动换新</div>
<div id="cd" style="font-size:30px;font-weight:700;margin-bottom:14px;font-variant-numeric:tabular-nums"></div>
<img id="qr" src="/api/accounts/${mQrView[1]}/qr.png?t=${mtime}" style="width:min(88vw,560px);background:#fff;padding:12px;border-radius:10px">
<div id="tip" style="color:#8b949e;font-size:13px;margin-top:14px">倒计时归零自动换新图 · 扫完回面板点「✓已扫完」</div>
<script>
var mtime=${mtime}, CYCLE=170000;
function tick(){
  var age=Date.now()-mtime, left=Math.max(0,CYCLE-age);
  var s=Math.ceil(left/1000), m=Math.floor(s/60);
  document.getElementById('cd').textContent = left>0 ? (m+':'+String(s%60).padStart(2,'0')) : '换新中…';
  document.getElementById('cd').style.color = s<30&&left>0 ? '#f85149' : '#3fb950';
  if(left<=0){ setTimeout(function(){ location.reload(); }, 3000); }
}
tick(); setInterval(tick, 1000);
</script>`);
    }

    /* QR 人工确认生命周期（2026-12-10）：done=扫码通过 / fail=终止失败 */
    const mQrResolve = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr-resolve$/);
    if (mQrResolve && method === 'POST') {
      const body = await readBody(req);
      const acc = getAccount(mQrResolve[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
      const action = String(body.action || '');
      if (!['done', 'fail'].includes(action)) return sendJson(res, 400, { ok: false, error: 'action 需为 done/fail' });
      const fs = await import('node:fs');
      fs.unlink(`${process.cwd()}/data/qr/${acc.id}.png`, () => {});
      const prev = acc.agy || {};
      if (action === 'done') {
        const detail = '人工确认：QR 扫码验证已通过';
        await patchAccount(acc.id, { agy: { ...prev, shell: { state: 'clean', detail, checkedAt: Date.now() } } });
        await addHistory(acc.id, { action: 'shellunlock', ok: true, detail });
        return sendJson(res, 200, { ok: true, state: 'clean' });
      }
      const detail = '人工终止：QR 扫码验证未完成';
      await patchAccount(acc.id, { agy: { ...prev, shell: { state: 'qr_failed', detail, checkedAt: Date.now() } } });
      await addHistory(acc.id, { action: 'shellunlock', ok: false, detail });
      return sendJson(res, 200, { ok: true, state: 'qr_failed' });
    }

    /* QR 截图端点（2026-12-10 人工扫码模式）：shellunlock 保鲜循环产物 */
    const mQr = p.match(/^\/api\/accounts\/([0-9a-f]+)\/qr\.png$/);
    if (mQr && method === 'GET') {
      const fs = await import('node:fs');
      const qrFile = `${process.cwd()}/data/qr/${mQr[1]}.png`;
      if (!fs.existsSync(qrFile)) return sendJson(res, 404, { ok: false, error: '无 QR 截图' });
      const buf = fs.readFileSync(qrFile);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store', 'content-length': buf.length });
      return res.end(buf);
    }

    const mAcc = p.match(/^\/api\/accounts\/([0-9a-f]+)$/);
    if (mAcc && method === 'GET') {
      const acc = getAccount(mAcc[1]);
      if (!acc) return sendJson(res, 404, { ok: false, error: '账号不存在' });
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
      const n = await removeAccounts([mAcc[1]]);
      return sendJson(res, 200, { ok: true, removed: n });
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
      const targets = ids.length ? listAccounts({ ids }) : listAccounts({});
      const { refreshAccessToken } = await import('./google/antigravity.js');
      const { zipStore } = await import('./util/zip.js');
      const files = [];
      const skipped = [];
      for (const acc of targets) {
        const rt = acc.agy?.refreshToken;
        if (!rt) { skipped.push({ email: acc.email, reason: '无 refreshToken（未跑过授权）' }); continue; }
        /* 子号容器模型：全家同 IP——子号没带代理时回退母号的代理（与 doAgProbe/doAgAuth 同款；
           否则 chainTunnel 拿 null exit 直接崩 host 读取，12-03 实证） */
        const owner = acc.parentId ? getAccount(acc.parentId) : null;
        const effAcc = !acc.proxy && owner?.proxy ? { ...acc, proxy: owner.proxy } : acc;
        let accessToken = '', expired = '';
        try {
          const r = await refreshAccessToken(rt, effAcc, { timeoutMs: 12000 });
          if (r.ok) {
            accessToken = r.accessToken;
            expired = new Date(Date.now() + (r.expiresIn || 3600) * 1000).toISOString();
          }
        } catch (e) {
          logger.dim(`[export-cpa] ${acc.email} token 刷新异常: ${String(e.message || e).slice(0, 80)}`);
        }
        if (!accessToken) { skipped.push({ email: acc.email, reason: 'access_token 刷新失败（RT 可能已死/被撤）' }); continue; }
        const auth = { type: 'antigravity', email: acc.email, access_token: accessToken, refresh_token: rt };
        if (expired) auth.expired = expired;
        const project = acc.agy?.unlock?.project;
        if (project) auth.project_id = project;
        files.push({ name: `antigravity-${acc.email}.json`, content: JSON.stringify(auth, null, 2) });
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
      // 逐个入队：某个账号已经有同动作在跑就跳过它，不能因为一条重复把整批打回。
      // 全部都被判重复时回 409（带 existingJobId），调用方据此提示「已经在跑了」。
      const jobs = [];
      const skipped = [];
      for (const acc of targets) {
        try {
          const taskParams =
            action === 'family'
              ? { ...(body.params || {}), invitees: [...(familyInviteesByMaster.get(acc.id) || [])], explicitInvitees: true }
              : action === 'familyremove'
                ? { ...(body.params || {}), members: familyRemoveByMaster.get(acc.id) || [] }
                : { invitees: body.invitees || [], ...(body.params || {}) };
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
      const safe = { ...config };
      return sendJson(res, 200, {
        ok: true,
        config: safe,
        meta: {
          chromeMajor: chromeMajor(),
          node: process.version,
          platform: process.platform,
          liveSessions: liveSessions.size,
          statusLabels: STATUS,
          actions: ACTIONS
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
      for (const k of ['login', 'family', 'payments', 'sms', 'proxy', 'warmup', 'fingerprint', 'webrtc', 'stealth', 'adspower', 'roxy']) {
        if (body[k] && typeof body[k] === 'object' && !Array.isArray(body[k])) patch[k] = body[k];
      }
      saveConfig(patch);
      reloadConfig();
      resetSmsBower();
      logger.info(`配置已更新: ${Object.keys(patch).join(', ')}`);
      return sendJson(res, 200, { ok: true, config });
    }

    // 接码平台连通性探测：只查余额，不取号、不花钱
    if (method === 'POST' && p === '/api/sms/balance') {
      const body = await readBody(req).catch(() => ({}));
      const cli = new SmsBower({
        apiKey: body.apiKey || undefined,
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
        apiKey: body.apiKey || undefined,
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
        apiKey: body.apiKey || undefined,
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

server.listen(PORT, HOST, () => {
  logger.ok(`Foogle 控制台: http://${HOST}:${PORT}`);
  logger.dim(`配置: ${abs('config/settings.json')}`);
  logger.dim(`账号: ${listAccounts().length} 个 | Chrome 主版本: ${chromeMajor()}`);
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
