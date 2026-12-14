import { ContainerSelection, containerMarkup, manualPromptHtml } from './container-workbench.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/* 示例文本：故意混用「方括号母号 + 缩进子号 + ---- / | / 空格键值」，用来验证解析容错 */
const IMPORT_SAMPLE = [
  '[master.a@gmail.com]',
  'child.a1@gmail.com-----pw1---null--JBSWY3DPEHPK3PXP',
  '  child.a2@gmail.com---pw2----null----1.2.3.4:8080',
  'master.b@gmail.com|pw3|GEZDGNBVGY3TQOJQ',
  '  child.b1@gmail.com 密码=pw4 2fa=JBSWY3DPEHPK3PXP'
].join('\n');

const state = {
  accounts: [],
  jobs: [],
  runtime: {},
  selected: new Set(),
  filter: '',
  q: '',
  hideDead: true,
  hideNoSub: true,
  config: null,
  meta: null,
  /* 登录账号与能力（服务端 /api/auth/me 下发；前端只用它做显隐，权限判定在服务端） */
  me: null,
  caps: {},
  logLines: 0,

  /* 钻取层级：null=母号列表外层；masterId=钻进该母号的子号操作台。
     搜索（state.q 非空）时强制扁平全局结果，跨层级找人不被层级挡住。 */
  masterView: null,
  /* 外部使用视图（2026-12-14 用户裁决）：导出交付后标 external 的号——
     不进列表/不参与批量/拉子号/自动化，切到「外部」专门查看，可拉回。 */
  viewExternal: false,
  externalAccounts: [],
  kind: 'masters',  /* 2026-12-07 两页拆分：masters=母号页 / children=子号页，同一份表格机械按角色过滤 */
  /* 导入人筛选（2026-12-14）：按登录账号 id 筛，'none' = 系统自动建档 */
  importedFilter: '',
  standaloneOpen: true,
  roleAware: false,
  serverTree: false,
  treeData: [],
  standaloneData: [],
  model: { tree: [], standalone: [] },

  /* 导入 */
  importCtx: 'outer', // outer=外层（隐藏子号角色）| child=母号子页（锁定归属）
  preview: null,
  importDegraded: false,
  toastTimer: null,
  headSig: ''
};

/* ------------------------------- 工具 ------------------------------- */
/** Gmail 身份规范化（与后端 src/util/gmail.js 同规，两边必须同步改）：
 * gmail 域下去点+去加号后缀+googlemail≡gmail；非 gmail 域只小写。
 * 用于成员邮箱↔子号邮箱对账——Google 界面显示注册时带点形态，裸比对会假阴性。 */
const normEmail = (raw) => {
  const s = String(raw || '').trim().toLowerCase();
  const at = s.lastIndexOf('@');
  if (at < 0) return s;
  let local = s.slice(0, at);
  let domain = s.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain !== 'gmail.com') return s;
  local = local.split('+')[0].replace(/\./g, '');
  return `${local}@${domain}`;
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const fmtTime = (ts) => {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const fmtLeft = (ms) => {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const h = Math.floor(ms / 3600000);
  const m = Math.round((ms % 3600000) / 60000);
  if (h >= 48) return `${Math.floor(h / 24)}天`;
  if (h >= 1) return `${h}h${m ? `${m}m` : ''}`;
  return `${m}m`;
};

const truncate = (s, n = 60) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

const pickNum = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

const safeStore = {
  get(key, fallback = '') {
    try {
      return typeof localStorage !== 'undefined' ? (localStorage.getItem(key) ?? fallback) : fallback;
    } catch {
      return fallback;
    }
  },
  set(key, val) {
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem(key, val);
    } catch {
      /* ignore */
    }
  }
};

const escHtml = (s) =>
  String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** 把平台/后端错误码翻成能照着做的提示 */
function smsMsg(err) {
  const s = String(err || '');
  if (/api_key/i.test(s)) return '填入 API Key 并保存后点「刷新国家」';
  if (/BAD_KEY/i.test(s)) return 'API Key 无效（平台返回 BAD_KEY）';
  if (/NO_BALANCE/i.test(s)) return '余额不足';
  if (/NETWORK|HTTP_5/i.test(s)) return `平台访问失败（${s}）`;
  return s || '未知错误';
}

/**
 * 国家列表：来自后端 /api/sms/countries（平台拉取 + 落盘缓存，24h）。
 * 没配 key 或拉不到时，至少保留当前选中的 ID，不让下拉变空导致配置被清掉。
 */
async function loadSmsCountries(force = false, selected = null) {
  const sel = document.querySelector('#cfg-sms-country');
  const meta = document.querySelector('#cfg-sms-meta');
  if (!sel) return [];
  try {
    const body = {
      apiKey: document.querySelector('#cfg-sms-key')?.value.trim() || undefined,
      service: document.querySelector('#cfg-sms-service')?.value.trim() || undefined
    };
    const r = force
      ? await api('/api/sms/countries', { method: 'POST', body })
      : await api('/api/sms/countries');
    const items = Array.isArray(r.items) ? r.items : [];
    const cur = selected != null ? Number(selected) : Number(sel.value || 0);
    if (!items.length) {
      sel.innerHTML = `<option value="${cur}">${cur} · 默认</option>`;
      if (meta) meta.textContent = smsMsg(r.error);
      return items;
    }
    sel.innerHTML = items
      .map((c) => {
        const price = c.price != null ? ` · ¥${c.price}` : '';
        const count = c.count != null ? `（${c.count}）` : '';
        return `<option value="${c.id}">${c.id} · ${escHtml(c.name)}${price}${count}</option>`;
      })
      .join('');
    if (items.some((c) => Number(c.id) === cur)) sel.value = String(cur);
    if (meta) {
      const when = r.fetchedAt ? new Date(r.fetchedAt).toLocaleString() : '—';
      meta.textContent = `国家 ${items.length} 个 · ${r.source || '?'}${r.fromCache ? '（缓存）' : ''} · ${when}${r.error ? ` · ${smsMsg(r.error)}` : ''}`;
    }
    return items;
  } catch (e) {
    if (meta) meta.textContent = smsMsg(e?.message || e);
    return [];
  }
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...opts,
    body: opts.body && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.ok === false) {
    const err = new Error(json.error || `HTTP ${res.status}`);
    /* 保留原始返回值：动作失败时要把 state / detail 一起显示，不能只说「失败」 */
    err.payload = json;
    err.status = res.status;
    throw err;
  }
  return json;
}

function toast(msg, level = 'ok', ms = 4200) {
  const box = $('#toast');
  if (!box) return;
  box.textContent = msg;
  box.className = `imp-toast show ${level}`;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => {
    box.className = 'imp-toast';
  }, ms);
}

/* 复制统一入口（2026-12-11 HTTP 部署修复）：navigator.clipboard 只在安全上下文
   （HTTPS/localhost）可用——服务现在跑在 http://IP:port 裸 HTTP 下，clipboard 恒为
   undefined。退到 execCommand('copy') + 临时 textarea 兜底，返回是否成功。 */
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true; } catch { /* 落兜底 */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length); /* iOS Safari 需要显式选区 */
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/* ------------------------------- 角色 / 槽位 ------------------------------- */
function roleOf(acc) {
  return String(acc?.role || '').toLowerCase();
}

const DEAD_OR_CAPTCHA_STATUS = new Set([
  'dead',
  'captcha',
  'qr_challenge',
  'needs_verification',
  'sms_required',
  'blocked',
  'suspended',
  'bad_password',
  'no_account'
]);

/** 死号 / 跳人机子号判定：母号本身不隐藏，非母号命中 screen=dead 或死号/人机族状态即视为需过滤对象 */
function isDeadOrCaptchaChild(acc) {
  if (!acc || roleOf(acc) === 'master') return false;
  if (acc.screen?.state === 'dead') return true;
  return DEAD_OR_CAPTCHA_STATUS.has(String(acc.status || '').toLowerCase());
}

/** 母号过滤判定：已确认无订阅（state==='none'）、反重力封禁（agy.state==='banned'）或手动标死；未侦察的新母号保留可见 */
function isNoSubMaster(acc) {
  if (!acc || roleOf(acc) !== 'master') return false;
  if (acc.agy?.state === 'banned') return true;
  if (acc.status === 'dead' || acc.screen?.state === 'dead') return true;
  const sub = acc.inspect?.subscription;
  if (!sub) return false;
  if (sub.state === 'none') return true;
  if (sub.state === 'active' && Array.isArray(sub.items) && sub.items.length === 0) return true;
  return false;
}

/** 提炼订阅简明摘要（用于母号/子号/独立号徽章统一展示） */
function summarizeSubscription(sub) {
  if (!sub) {
    return { state: 'unchecked', cls: 'dim', short: '订阅未检', tip: '尚未侦察订阅（母号登录后自动侦察）' };
  }
  if (sub.state === 'none' || (sub.state === 'active' && Array.isArray(sub.items) && sub.items.length === 0)) {
    return { state: 'none', cls: 'bad', short: '无订阅', tip: sub.detail || '两个来源均未发现有效订阅' };
  }
  if (sub.state === 'active') {
    const items = Array.isArray(sub.items) ? sub.items : [];
    const names = items.map((i) => String(i?.name || '').trim()).filter(Boolean);
    let short = '已订阅';
    if (names.some((n) => /ai\s*ultra/i.test(n))) short = 'AI Ultra';
    else if (names.some((n) => /ai\s*(pro|premium)/i.test(n))) short = 'AI Pro';
    else if (names[0]) short = truncate(names[0], 16);
    const tipParts = items.map((i) => [i.name, i.renew || i.note || ''].filter(Boolean).join(' · ')).filter(Boolean);
    return { state: 'active', cls: 'ok', short, tip: tipParts.join(' | ') || sub.detail || short };
  }
  return { state: 'unknown', cls: 'dim', short: '订阅未知', tip: sub.detail || sub.state || '订阅状态未知' };
}

function subscriptionBadge(acc, kind, group) {
  const r = roleOf(acc);
  if (r === 'master') {
    const s = summarizeSubscription(acc.inspect?.subscription);
    return `<span class="chip chip-inspect ${s.cls}" title="订阅: ${esc(s.tip)}">${esc(s.short)}</span>`;
  }
  if (r === 'child') {
    if (acc.inspect?.subscription) {
      const s = summarizeSubscription(acc.inspect.subscription);
      return `<span class="chip chip-inspect ${s.cls}" title="订阅: ${esc(s.tip)}">${esc(s.short)}</span>`;
    }
    const parent =
      group?.master ||
      (acc.parentId ? findGroup(acc.parentId)?.master || (state.accounts || []).find((a) => a.id === acc.parentId) : null);
    if (!parent) {
      return '<span class="chip chip-inspect dim" title="未绑定母号，订阅未知">订阅未检</span>';
    }
    const ms = summarizeSubscription(parent.inspect?.subscription);
    const joined = String(acc.inviteState || '').toLowerCase() === 'joined';
    const sharingOff = parent.inspect?.family?.sharing === 'off';
    if (ms.state === 'active') {
      if (joined && !sharingOff) {
        return `<span class="chip chip-inspect ok" title="已进家庭并共享母号订阅：${esc(ms.tip)}">共享·${esc(ms.short)}</span>`;
      }
      if (joined && sharingOff) {
        return `<span class="chip chip-inspect warn" title="已进家庭，母号持有 ${esc(ms.short)} 但家庭共享未开启">待开共享(${esc(ms.short)})</span>`;
      }
      return `<span class="chip chip-inspect dim" title="母号持有 ${esc(ms.short)}，加入家庭组后可共享">待享·${esc(ms.short)}</span>`;
    }
    if (ms.state === 'none') {
      return `<span class="chip chip-inspect bad" title="所属母号（${esc(parent.email)}）无有效订阅">无订阅</span>`;
    }
    return `<span class="chip chip-inspect dim" title="所属母号尚未侦察订阅">母号订阅未检</span>`;
  }
  // standalone
  const s = summarizeSubscription(acc.inspect?.subscription);
  return `<span class="chip chip-inspect ${s.cls}" title="订阅: ${esc(s.tip)}">${esc(s.short)}</span>`;
}

function isAccountVisible(acc) {
  if (!acc) return false;
  const bypassMasterFilter = state.filter === 'agy_banned' || state.filter === 'dead';
  if (state.hideNoSub && !bypassMasterFilter && isNoSubMaster(acc)) return false;
  if (state.hideNoSub && !bypassMasterFilter && !state.masterView && !state.q && roleOf(acc) === 'child' && acc.parentId) {
    const p = (state.accounts || []).find((a) => a.id === acc.parentId);
    if (p && isNoSubMaster(p)) return false;
  }
  if (state.hideDead && !DEAD_OR_CAPTCHA_STATUS.has(state.filter) && state.filter !== 'agy_banned' && isDeadOrCaptchaChild(acc)) return false;
  return true;
}

/* 导入人筛选命中判定（2026-12-14）：服务端为保住树结构会把「承载命中子号的母号」也返回
   （不然子号没有父节点，子号页就丢了），但母号页不该因此冒出不是该导入人的母号
   ——这里在渲染层把它挡掉。 */
function accMatchesScope(acc) {
  if (!acc || !state.importedFilter) return true;
  const by = String(acc.importedBy || '');
  return state.importedFilter === 'none' ? !by : by === state.importedFilter;
}

function slotsOf(acc, children) {
  const s = acc?.slots || {};
  const fallbackUsed = Array.isArray(children) ? children.length : 0;
  const used = pickNum(s.used, fallbackUsed);
  const cap = pickNum(s.capacity, pickNum(acc?.capacity, 5)) || 5;
  const over = s.overCapacity === true || used > cap;
  const free = pickNum(s.free, Math.max(0, cap - used));
  return { used, capacity: cap, free, overCapacity: over };
}

function roleBadge(acc, kind) {
  const role = roleOf(acc) || (kind === 'master' ? 'master' : kind === 'child' ? 'child' : '');
  if (role === 'master') return '<span class="tree-role tree-role-master">母号</span>';
  if (role === 'child') return '<span class="tree-role tree-role-child">子号</span>';
  if (role === 'standalone') return '<span class="tree-role tree-role-standalone">未分组</span>';
  return '';
}

function slotBadge(acc, children) {
  /* 挂载数是组织关系不是家庭席位——容量概念已废（2026-12-03 用户裁决），开启过滤时展示可见可用子号数 */
  const all = Array.isArray(children) ? children : [];
  if (state.hideDead && all.length) {
    const alive = all.filter((c) => !isDeadOrCaptchaChild(c)).length;
    const deadN = all.length - alive;
    const tip = deadN > 0 ? `可用子号 ${alive} 个（已隐藏死号/人机 ${deadN} 个）` : `挂载子号 ${alive} 个`;
    return `<span class="tree-slot" title="${esc(tip)}">${alive} 子号</span>`;
  }
  const s = slotsOf(acc, all);
  return `<span class="tree-slot" title="挂载子号 ${s.used} 个">${s.used} 子号</span>`;
}

const INVITE_MAP = {
  joined: ['ok', '已加入'],
  sent: ['info', '已发送'],
  pending: ['muted', '待处理'],
  rejected: ['bad', '被拒绝'],
  conflict: ['bad', '冲突'],
  failed: ['bad', '失败']
};

function inviteBadge(acc) {
  const st = String(acc?.inviteState || '').toLowerCase();
  /* none / unknown 是「还没邀请」的默认值，不占徽章位 */
  if (!st || st === 'none' || st === 'unknown') return '';
  const [cls, label] = INVITE_MAP[st] || ['muted', st];
  return `<span class="tree-inv tree-inv-${cls}" title="inviteState=${esc(st)}">${esc(label)}</span>`;
}

/* 后端 doFamilyAccept 的 result.state / 失败返回的 state 文案（no_invite / captcha / unknown …） */
const FAMILY_STATE_LABEL = {
  joined: '已加入家庭',
  sent: '邀请已发送',
  pending: '邀请待处理',
  rejected: '邀请被拒绝',
  conflict: '家庭冲突',
  no_invite: '没有待处理邀请',
  captcha: '需要过验证码',
  unknown: '结果未知，需人工确认',
  none: '还没有邀请'
};

/** 从返回值里挖出 state，拼成 `no_invite（没有待处理邀请）` 这种可直接进 toast 的片段 */
function familyStateHint(src) {
  if (!src || typeof src !== 'object') return '';
  const st = String(src.state || src.result?.state || '').toLowerCase();
  if (!st) return '';
  const label = FAMILY_STATE_LABEL[st] || '';
  return label ? `${st}（${label}）` : st;
}

/** 子号 inviteState 对应的「接受邀请」按钮 title */
function acceptTitleFor(inviteState) {
  const st = String(inviteState || '').toLowerCase();
  if (st === 'joined') return '已加入家庭';
  if (st === 'rejected') return '上次被拒绝，可重试';
  if (st === 'conflict') return '家庭冲突，可重试';
  return '接受母号发来的家庭邀请';
}

/* ------------------------------- 数据模型 ------------------------------- */
function rebuildModel() {
  const all = state.accounts || [];
  state.roleAware = all.some((a) => roleOf(a));
  const tree = [];
  const standalone = [];

  if (state.serverTree && state.roleAware) {
    for (const g of state.treeData || []) {
      const master = g.master || g;
      if (!master || !master.id) continue;
      const children = Array.isArray(g.children) ? g.children.slice() : [];
      tree.push({ master, children, slots: g.slots || master.slots || null });
    }
    for (const a of state.standaloneData || []) standalone.push(a);
    /* 服务端 tree 里漏掉的账号（理论上不该出现）也要能看见 */
    const seen = new Set();
    tree.forEach((g) => {
      seen.add(g.master.id);
      g.children.forEach((c) => seen.add(c.id));
    });
    standalone.forEach((a) => seen.add(a.id));
    for (const a of all) if (!seen.has(a.id)) standalone.push(a);
  } else if (state.roleAware) {
    /* 兜底：服务端没给 tree，前端按 role/parentId/parentEmail 自行分组 */
    const masters = all.filter((a) => roleOf(a) === 'master');
    const childPool = all.filter((a) => roleOf(a) === 'child');
    const placed = new Set();
    for (const m of masters) {
      const children = childPool.filter((c) => {
        if (placed.has(c.id)) return false;
        const byId = c.parentId && c.parentId === m.id;
        const byEmail = !c.parentId && c.parentEmail && c.parentEmail === m.email;
        return Boolean(byId || byEmail);
      });
      children.forEach((c) => placed.add(c.id));
      tree.push({ master: m, children, slots: m.slots || null });
    }
    for (const a of all) {
      if (roleOf(a) === 'master') continue;
      if (roleOf(a) === 'child' && placed.has(a.id)) continue;
      standalone.push(a);
    }
  }
  state.model = { tree, standalone };
}

function pruneSelection() {
  const byId = new Map((state.accounts || []).map((a) => [a.id, a]));
  for (const id of [...state.selected]) {
    const acc = byId.get(id);
    if (!acc || !isAccountVisible(acc)) state.selected.delete(id);
  }
}

/* ------------------------------- 渲染：表头 / 行 ------------------------------- */
function colKeys() {
  /* 导入人列需要用户列表把 id 翻成邮箱——只有能读账号列表的角色才加这列 */
  const importer = state.caps?.usersRead ? ['importer'] : [];
  if (!state.roleAware) return ['check', 'account', 'status', 'proxy', 'fp', 'stat', ...importer, 'actions'];
  return ['check', 'account', 'status', 'proxy', 'fp', 'last', ...importer, 'actions'];
}

const COL_LABEL = {
  account: '账号',
  status: '状态',
  proxy: '代理',
  fp: '指纹',
  stat: '统计',
  last: '最近动作',
  importer: '导入人',
  actions: '操作'
};

function renderHead() {
  const keys = colKeys();
  const sig = keys.join(',');
  const head = $('#head-row');
  if (!head) return;
  if (state.headSig !== sig) {
    state.headSig = sig;
    head.innerHTML = keys
      .map((k) => {
        if (k === 'check') return '<th class="c-check"><input type="checkbox" id="check-all" /></th>';
        return `<th class="${k === 'actions' ? 'c-actions' : ''}">${COL_LABEL[k] || ''}</th>`;
      })
      .join('');
  }
  const all = $('#check-all');
  if (!all) return;
  /* 全选边界=当前可见行：母号列表里全选只选母号，子号操作台里全选只选子号。
     外部视图无勾选单元格——全选失效禁用，防止选进看不见的树模型行 */
  const ids = state.viewExternal ? [] : buildRows().filter((d) => d.acc).map((d) => d.acc.id);
  all.disabled = state.viewExternal;
  const n = ids.filter((id) => state.selected.has(id)).length;
  all.checked = n > 0 && ids.length > 0 && n === ids.length;
  all.indeterminate = n > 0 && n < ids.length;
  all.onchange = (e) => {
    if (e.target.checked) ids.forEach((id) => state.selected.add(id));
    else ids.forEach((id) => state.selected.delete(id));
    renderAll();
  };
}

function statusChip(acc) {
  const cls = `s-${esc(acc.status)}`;
  const label = acc.statusLabel || acc.status;
  return `<span class="chip ${cls}" title="${esc(acc.statusDetail || '')}">${esc(label)}</span>`;
}

function fingerprintCell(fp) {
  const f = fp || {};
  const tip = [
    f.platform,
    f.screen,
    f.cores != null ? `${f.cores}核/${f.memory || '—'}` : '',
    f.timezone,
    f.locale,
    f.gpu
  ]
    .filter(Boolean)
    .join(' · ');
  return `<div class="fp" title="${esc(tip)}">
    <div>${esc(f.platform || '—')} · ${esc(f.screen || '—')}</div>
    <div class="fp-sub">${esc(f.timezone || '—')} · ${esc(f.locale || '—')}</div>
  </div>`;
}

function proxyCell(acc) {
  // 子号不占代理：住母号容器窗，出口 = 母号代理
  if (acc.role === 'child' && acc.parentId) return '<span class="dim" title="容器内所有子号共享母号代理出口">随母号容器</span>';
  if (!acc.proxy) return '<span class="dim">直连</span>';
  const info = acc.proxyInfo;
  const masked = acc.proxyMasked || acc.proxy;
  if (!info) {
    return `<div class="proxy-cell" title="${esc(acc.proxy)}"><div class="proxy-main">${esc(masked)}</div></div>`;
  }
  const cls = info.ok ? 'ok' : 'bad';
  const main = info.ok
    ? [info.exitIp || '连通', info.country || '', info.ms != null ? `${info.ms}ms` : ''].filter(Boolean).join(' · ')
    : `不通 · ${truncate(info.error || '失败', 26)}`;
  return `<div class="proxy-cell" title="${esc(acc.proxy)}">
    <div class="proxy-main ${cls}">${esc(main)}</div>
    <div class="proxy-sub">${esc(masked)}</div>
  </div>`;
}

function statCell(acc) {
  const st = acc.stats || {};
  const ok = st.loginOk || 0;
  const fail = st.loginFail || 0;
  return `<td class="mono dim" style="font-size:11px">
    登录 ${ok}/${ok + fail}<br />
    邀请 ${st.familySent || 0} · 支付 ${st.paymentsClosed || 0}
  </td>`;
}

function lastCell(acc) {
  const h = (acc.history || [])[0] || null;
  const st = acc.stats || {};
  const actMap = {
    launch: '启动',
    login: '登录',
    family: '邀请并加入',
    payments: '关闭付款资料',
    chain: '全链路',
    verify: '核对',
    shellunlock: 'GCP验证',
    agauth: '授权',
    agprobe: '探测',
    agyquota: '额度',
    gcpunlock: '解锁GCP',
    familyaccept: '加入家庭',
    'mark-dead': '手动标死',
    'unmark-dead': '解除死号',
    'bind-container': '绑定Roxy容器',
    'unbind-container': '解绑Roxy容器',
    childenv: '同步容器',
    containerscan: '扫描登录态',
    familysync: '同步成员',
    warmup: '预热',
    close: '关闭'
  };
  const act = h ? actMap[h.action] || h.action : '—';
  const okMark = ['session_unconfirmed','qr_unverified'].includes(h?.state) ? '<span class="tree-inv tree-inv-muted">待核对</span>' :
    h?.ok === false ? '<span class="tree-inv tree-inv-bad">失败</span>' : '';
  return `<td>
    <div class="tree-line"><span class="mono" style="font-size:11px">${esc(act)}</span>${okMark}</div>
    <div class="detail">${esc(fmtTime(h?.ts))} · 登录 ${st.loginOk || 0}/${(st.loginOk || 0) + (st.loginFail || 0)}</div>
  </td>`;
}
/** 导入人（2026-12-14 用户裁决）：执行导入的登录账号——不同管理员导入的母号/子号各记各的。
 *  空 = 系统自动建档（容器同步自动拉子号、被引用自动建母号），显示为「系统」。
 *  只对能读账号列表的角色渲染这一列（colKeys 决定），普通渠道看不到别的人。 */
function importerText(acc) {
  if (!acc?.importedBy) return '系统';
  const u = (state.userCache?.users || []).find((x) => x.id === acc.importedBy);
  return u?.email || acc.importedBy;
}

function importerCell(acc) {
  const txt = importerText(acc);
  const tip = acc.importedBy
    ? `导入人：${txt}${acc.importedAt ? ` · ${fmtTime(acc.importedAt)}` : ''}（点下方的「导入人」筛选可只看这个人导入的号）`
    : '系统自动建档（容器同步自动拉取 / 被母号引用自动建号），非人工导入';
  return `<td><span class="imp-cell${acc.importedBy ? '' : ' dim'}" title="${esc(tip)}">${esc(txt)}</span></td>`;
}

/** agy.unlock / shell / requestProbe 收敛为同一份解锁态；任何来源证明已解锁时，不再显示云验证中间态。 */
function agyUnlockSummary(acc) {
  const agy = acc.agy || {};
  const un = agy.unlock || {};
  const req = agy.requestProbe || {};
  const sh = agy.shell || {};
  const hasRt = Boolean(agy.refreshToken);
  const verifyText = `${req.error || ''} ${req.detail || ''}`.toLowerCase();
  const verifyNeeded =
    /verify your account|validation_required|further action is required|verify=/.test(verifyText) ||
    un.state === 'eligible' ||
    (un.state !== 'unlocked' && req.ok !== true && ['verify', 'manual_qr', 'manual_checking', 'unlocking', 'manual_confirmed', 'qr_failed', 'qr_unverified', 'sms_failed'].includes(sh.state));
  const banned = agy.state === 'banned' || sh.state === 'disabled';
  const unlocked = !banned && (req.ok === true || (un.state === 'unlocked' && !verifyNeeded) || (sh.state === 'clean' && !verifyNeeded));
  const blocked = banned || un.state === 'ineligible';
  const confirming = !unlocked && !blocked && ['manual_confirmed', 'manual_checking', 'unlocking'].includes(sh.state);
  const probeFailed = !unlocked && !blocked && sh.state === 'probe_failed';
  const pending = !unlocked && !blocked && verifyNeeded;
  const state = !hasRt
    ? 'unauth'
    : unlocked
      ? 'unlocked'
      : blocked
        ? 'blocked'
        : sh.state === 'qr_unverified' ? 'qr_unverified' : confirming
          ? 'confirming'
          : probeFailed
            ? 'probe_failed'
            : pending
              ? 'pending'
              : un.state || sh.state || req.checkedAt
                ? 'unknown'
                : 'untested';
  const map = {
    unlocked: ['ok', '已解锁'],
    blocked: ['bad', '不可解锁'],
    confirming: ['warn', '复核中'],
    qr_unverified: ['warn', '解锁未核实'],
    probe_failed: ['bad', '复核失败'],
    pending: ['warn', '未解锁'],
    unknown: ['dim', '解锁未知'],
    untested: ['dim', '解锁未测'],
    unauth: ['dim', '未解锁']
  };
  const [cls, label] = map[state];
  const detail = [un.detail || '', sh.detail || '', req.ok ? '' : req.error || req.detail || ''].filter(Boolean).join(' · ');
  return { hasRt, un, req, sh, verifyNeeded, banned, unlocked, blocked, confirming, probeFailed, pending, state, cls, label, detail };
}

function accountCell(acc, kind, group) {
  const inSearch = Boolean(state.q);
  const headBadges = [
    acc.live ? '<span class="badge live">运行中</span>' : '',
    inSearch || kind === 'plain' ? roleBadge(acc, kind) : ''
  ]
    .filter(Boolean)
    .join('');

  /* 两页拆分（2026-12-07）：子号页行内一眼可见 母号归属+池容器——划分结果的直接反馈 */
  const assocBadges = state.kind === 'children' && kind !== 'master'
    ? (() => {
        const parentEmail = acc.parentId
          ? (state.accounts || []).find((x) => x.id === acc.parentId)?.email || ''
          : '';
        return [
          parentEmail
            ? `<span class="badge" title="已划分给母号 ${esc(parentEmail)}（组织关联）">⌂ ${esc(parentEmail.split('@')[0])}</span>`
            : '<span class="badge badge-warn" title="未划分母号——用「划分母号」批量关联">未划分</span>',
          acc.poolContainerId
            ? `<span class="badge badge-ok" title="池容器归属">池</span>`
            : ''
        ].join('');
      })()
    : '';
  const unlock = agyUnlockSummary(acc);
  const unlockBadge = unlock.hasRt
    ? `<span class="badge ${unlock.cls === 'dim' ? '' : `badge-${unlock.cls}`}" title="${esc(unlock.detail || '反重力/GCP 解锁状态')}">${unlock.label}</span>`
    : '';
  /* 渠道归属（2026-12-14 账号体系）：只对超管/管理员显示——渠道角色看到的本来就是自己的号，
     标出来反而噪音。渠道账号名从用户列表缓存里查，查不到就退化成 id。 */
  const chOwner = (state.me?.role === 'channel' || !acc.channelUserId)
    ? ''
    : (() => {
        const u = (state.userCache?.users || []).find((x) => x.id === acc.channelUserId);
        return `<span class="badge" title="归属渠道账号 ${esc(acc.channelUserId)}">⇢ ${esc(u?.email || acc.channelUserId)}</span>`;
      })();
  const tags = [
    subscriptionBadge(acc, kind, group),
    assocBadges,
    chOwner,
    kind === 'child' ? inviteBadge(acc) : '',
    inspectBadges(acc),
    qrButton(acc),
    acc.hasTotp ? '<span class="badge">2FA</span>' : '',
    acc.hasPassword === false ? '<span class="badge badge-warn">缺密码</span>' : '',
    // 反重力徽章：封=红「反重力封」 / 掉授权=红「掉授权」 / 已拿 RT 或探测正常=绿「已授权」
    acc.agy?.state === 'banned'
      ? '<span class="badge badge-bad" title="反重力 TOS 封禁，详情见抽屉">反重力封</span>'
      : acc.agy?.state === 'unauthorized'
        ? '<span class="badge badge-bad" title="refresh_token 已被 Google 吊销（invalid_grant），需重新跑授权">掉授权</span>'
        : acc.agy?.state === 'clean'
        ? `<span class="badge badge-ok" title="反重力已授权 · 探测正常${acc.agy.checkedAt ? ` · ${fmtTime(acc.agy.checkedAt)}` : ''}">已授权</span>`
        : acc.agy?.refreshToken
          ? `<span class="badge badge-ok" title="反重力 OAuth 已授权${acc.agy.authorizedAt ? ` · ${fmtTime(acc.agy.authorizedAt)}` : ''}">已授权</span>`
          : '',
    unlockBadge,
    // 死号（人机检测判死或人工手动标记）——行级可见
    acc.screen?.state === 'dead' || acc.status === 'dead'
      ? `<span class="badge badge-bad" title="${esc(
          acc.screen?.reason === 'manual' ? acc.screen?.detail || '手动标记死号' : `人机检测判死: ${acc.screen?.reason || 'dead'}`
        )}">死号</span>`
      : ''
  ]
    .filter(Boolean)
    .join('');

  const emailCls =
    kind === 'master' ? 'tree-email tree-email-master' : kind === 'child' ? 'tree-email tree-email-child' : 'tree-email';
  const lead = kind === 'child' && inSearch ? '<span class="tree-branch">└</span>' : '';
  const parentEmail = acc.parentEmail || group?.master?.email || '';
  const parentLine =
    kind === 'child' && inSearch && parentEmail ? `<div class="tree-parent">所属母号 ${esc(parentEmail)}</div>` : '';
  const detailText = acc.label || acc.statusDetail || '';
  const detail = detailText ? `<div class="detail" title="${esc(detailText)}">${esc(detailText)}</div>` : '';
  const tagRow = tags ? `<div class="acc-tags">${tags}</div>` : '';

  /* 行内凭据直显（2026-12-07 用户裁决）：邮箱点文本即复制，密码/2FA 按钮复制。
     2FA 复用抽屉的 data-totp 契约（服务端现算验证码），密码为明文小字+复制钮。 */
  const pwLine = acc.password
    ? `<div class="acc-cred"><span class="cred-pw mono">${esc(acc.password)}</span><button class="btn mini copy cred-copy" data-copytext="${esc(acc.password)}" title="复制密码">复制</button>${
        acc.hasTotp ? `<button class="btn mini copy cred-copy" data-totp="${esc(acc.id)}" title="生成当前 2FA 验证码并复制">2FA</button>` : ''
      }</div>`
    : acc.hasTotp
      ? `<div class="acc-cred"><button class="btn mini copy cred-copy" data-totp="${esc(acc.id)}" title="生成当前 2FA 验证码并复制">2FA</button></div>`
      : '';

  return `<div class="acc-head">${lead}<span class="${emailCls} copyable" data-copytext="${esc(acc.email)}" title="点击复制邮箱">${esc(acc.email)}</span>${headBadges}</div>${pwLine}${tagRow}${parentLine}${detail}`;
}

/**
 * 行内动作矩阵：
 * - 母号（kind=master）：启动/登录/邀请/关支付/链路/核对/置前/测代理/关闭 + 挂载子号 + 解除全部子号
 * - 子号（role=child）：启动/登录/「接受邀请」/关支付/链路/核对/置前/测代理/关闭
 *   子号不渲染「邀请」——family 是母号发起邀请的动作，点了只会白跑
 * - 未分组 / role 缺失（老库）：与改造前完全一致，仍保留「邀请」
 */
/**
 * 行内动作矩阵（2026-12-02 大精简）：
 * 概览行只留 3 个高频键——启动/关闭（按 live 态切换）+ 登录 + 详情。
 * 邀请/接受邀请/核对/链路/关支付/测代理/置前/2FA/挂载/解除全部子号
 * 全部收进详情抽屉（openDrawer），批量操作走工具栏。
 */
function actionButtons(acc, isMaster, group) {
  const b = (act, label, cls = '') =>
    `<button class="btn mini ${cls}" data-act="${act}" data-id="${esc(acc.id)}">${label}</button>`;
  const power = acc.live ? b('close', '关闭') : b('launch', '启动');
  /* 母号的钻取入口：「子号 n ›」点进该母号的子号操作台（开启过滤时只计非死号/人机的可用子号） */
  const allKids = group?.children || [];
  const aliveKidsCount = allKids.filter((c) => !isDeadOrCaptchaChild(c)).length;
  const hiddenKidsCount = allKids.length - aliveKidsCount;
  const drillCount = state.hideDead && allKids.length ? aliveKidsCount : slotsOf(acc, allKids).used;
  const drillTip =
    state.hideDead && hiddenKidsCount > 0
      ? `进入子号操作台（可用 ${aliveKidsCount} 个，已隐藏死号/人机 ${hiddenKidsCount} 个）`
      : '进入该母号的子号操作台';
  /* 钻取已废（2026-12-07 两页拆分）：母号行不再渲染子号入口，子号在独立子号页管理 */
  const drill = '';
  const isDead = acc.screen?.state === 'dead' || acc.status === 'dead';
  const deadBtn = !isMaster
    ? isDead
      ? `<button class="btn mini" data-unmark-dead="${esc(acc.id)}" title="解除死号标记，恢复可操作状态">恢复</button>`
      : `<button class="btn mini" data-mark-dead="${esc(acc.id)}" title="手动将该账号标记为死号（开启过滤时自动隐藏）">标死</button>`
    : '';
  const unlock = agyUnlockSummary(acc);
  const { hasRt, req, unlocked: gcpDone, state: gcpState, verifyNeeded: gcpPending, banned: gcpBlocked } = unlock;
  const authTitle = hasRt ? '反重力已授权；点击可在本号已登录窗口重新授权刷新 RT' : '反重力授权：在本号已登录窗口走 OAuth 同意流，自动拿 refresh token';
  const authBtn = `<button class="btn mini" data-act="agauth" data-id="${esc(acc.id)}" title="${esc(authTitle)}">授权</button>`;
  const probeTitle = !hasRt
    ? '先完成反重力授权拿 refresh token 后开放'
    : `反重力探测：RT刷新 → loadCodeAssist → generateContent 最小请求，落盘连通/解锁状态（429 配额耗尽也算通）${req.checkedAt ? `（上次：${req.ok ? '成功' : `失败 ${req.error || req.detail || ''}`} · ${fmtTime(req.checkedAt)}）` : ''}`;
  const probeBtn = `<button class="btn mini ${req.ok === true ? 'ok' : req.ok === false ? 'danger' : ''}" data-act="agprobe" data-id="${esc(acc.id)}"${!hasRt ? ' disabled' : ''} title="${esc(probeTitle)}">探测</button>`;
  const quota = acc.agy?.quota || {};
  /* 探测中反馈：任务在队列/运行时按钮变「额度…」并禁用——否则点了像没反应（探针最坏 ~45s） */
  const quotaBusy = (state.jobs || []).some((j) => j.accountId === acc.id && j.action === 'agyquota' && (j.state === 'queued' || j.state === 'running'));
  const quotaTitle = !hasRt
    ? '先完成反重力授权拿 refresh token 后开放'
    : `反重力额度：retrieveUserQuotaSummary 分组 5h/周窗口 + retrieveUserQuota 按模型${quota.checkedAt ? `（上次：${quota.ok ? quota.detail || '成功' : `失败 ${quota.detail || ''}`} · ${fmtTime(quota.checkedAt)}）` : ''}`;
  const quotaBtn = `<button class="btn mini ${quota.ok === true ? 'ok' : quota.ok === false ? 'danger' : ''}" data-act="agyquota" data-id="${esc(acc.id)}"${!hasRt || quotaBusy ? ' disabled' : ''} title="${esc(quotaBusy ? '额度探测进行中…' : quotaTitle)}">${quotaBusy ? '额度…' : '额度'}</button>`;
  const gcpTitle = !hasRt
    ? '先完成反重力授权拿 refresh token 后开放'
    : gcpDone
      ? '已解锁，无需重复执行'
      : gcpState === 'confirming'
        ? '扫码结果复核中，尚未计入成功次数'
        : `解锁GCP：先探测，发现验证门时走 Cloud Shell+QR，完成后自动复核请求${req.error ? `（上次失败：${req.error}）` : ''}`;
  const gcpBtn = `<button class="btn mini ${gcpDone ? 'ok' : gcpPending || gcpBlocked || req.ok === false ? 'danger' : ''}" data-act="gcpunlock" data-id="${esc(acc.id)}"${
    !hasRt || gcpDone ? ' disabled' : ''
  } title="${esc(gcpTitle)}">解锁GCP</button>`;
  return [
    drill,
    power,
    b('login', '登录'),
    authBtn,
    probeBtn,
    quotaBtn,
    gcpBtn,
    deadBtn,
    !isMaster
      ? `<button class="btn mini danger ghost" data-soft-del="${esc(acc.id)}" title="假删除：只把账号标已删除藏出列表，不碰 Roxy 窗口与窗内登录会话">删除</button>`
      : `<button class="btn mini danger ghost" data-hard-del="${esc(acc.id)}" title="真删除：删账号记录并连同指纹浏览器窗口一起删除（子号自动降级独立号），不可恢复">删除</button>`,
    `<button class="btn mini" data-detail="${esc(acc.id)}" title="详情抽屉：全部操作 + 家庭/付款/订阅侦察 + 密钥复制">详情</button>`
  ].join('');
}

function cellsFor(acc, desc) {
  const kind = desc.kind;
  return colKeys()
    .map((k) => {
      if (k === 'check') {
        const sel = state.selected.has(acc.id) ? 'checked' : '';
        return `<td class="c-check"><input type="checkbox" data-check="${esc(acc.id)}" ${sel} /></td>`;
      }
      if (k === 'account')
        return `<td class="tree-account${kind === 'child' && state.q ? ' tree-indent' : ''}">${accountCell(acc, kind, desc.group)}</td>`;
      if (k === 'status')
        return `<td>${statusChip(acc)}<div class="detail">${esc(fmtTime(acc.statusAt))}</div></td>`;
      if (k === 'proxy') return `<td>${proxyCell(acc)}</td>`;
      if (k === 'fp') return `<td>${fingerprintCell(acc.fingerprint)}</td>`;
      if (k === 'stat') return statCell(acc);
      if (k === 'last') return lastCell(acc);
      if (k === 'importer') return importerCell(acc);
      if (k === 'actions')
        return `<td class="c-actions"><div class="actions">${actionButtons(acc, kind === 'master', desc.group)}</div></td>`;
      return '<td></td>';
    })
    .join('');
}

function drillGroup() {
  return state.masterView ? state.model.tree.find((g) => g.master.id === state.masterView) || null : null;
}

/** 当前上下文实际可见的行描述——批量作用域/全选都以此为边界（你看到的就是作用域） */
function buildRows() {
  const out = [];
  const { tree, standalone } = state.model;
  if (!state.roleAware) {
    (state.accounts || []).filter(isAccountVisible).forEach((acc) => out.push({ kind: 'plain', acc }));
    return out;
  }
  /* 两页拆分（2026-12-07 母号容器废除，用户裁决）：母子分页扁平管理，钻取层级整体废除。
     kind=masters → 只有母号；kind=children → 子号+独立号（未划分=无 parentId）。
     搜索不跨页——母号页搜不出子号是正确的（它们在另一页）。 */
  const wantMaster = state.kind !== 'children';
  for (const g of tree) {
    const inTree = (state.accounts || []).some((a) => a.id === g.master.id);
    if (wantMaster) {
      if (inTree && isAccountVisible(g.master) && accMatchesScope(g.master)) out.push({ kind: 'master', acc: g.master, group: g });
    } else {
      for (const c of g.children || []) {
        if ((state.accounts || []).some((a) => a.id === c.id) && isAccountVisible(c)) out.push({ kind: 'child', acc: c, group: g });
      }
    }
  }
  if (!wantMaster) {
    for (const acc of standalone) {
      if ((state.accounts || []).some((a) => a.id === acc.id) && isAccountVisible(acc)) out.push({ kind: 'plain', acc });
    }
    /* 子号页扁平排序（2026-12-08 用户裁决）：按导入时间倒序——新导入的号最需要处理
       （登录/检测漏斗在它们身上），置顶即所见。同批时间戳并列时邮箱字母序兜底 */
    const cmpE = (x, y) => String(x.acc.email || '').localeCompare(String(y.acc.email || ''));
    out.sort((a, b) => (b.acc.createdAt || 0) - (a.acc.createdAt || 0) || cmpE(a, b));
  }
  return out;
}

/** 母号侦察徽章：家庭组/付款资料状态一眼可见，tooltip 带细节。
 *  状态语义见 src/google/inspect.js——manager=家庭管理员, open=付款资料开启 */
/* QR 查看链接（人工扫码模式）：列表只给独立 URL，不在行内嵌图/确认按钮 */
function qrButton(acc) {
  const unlock = agyUnlockSummary(acc);
  if (unlock.state === 'unlocked' || !['manual_qr', 'manual_checking', 'unlocking'].includes(acc.agy?.shell?.state)) return '';
  return `<a class="chip chip-inspect warn" href="/qrc?focus=${acc.id}" target="_blank"
    title="打开扫码队列（已定位到本号的 QR；手动换新，扫码成功自动复核）" style="text-decoration:none;cursor:pointer">📱 QR链接</a>`;
}

function inspectBadges(acc) {
  const ins = acc.inspect;
  if (!ins || acc.role !== 'master') return '';
  const chips = [];
  if (ins.family) {
    const f = ins.family;
    const map = {
      manager: ['ok', `家庭 ${f.memberCount != null ? f.memberCount + 1 : '?'}/6`],
      no_family: ['warn', '无家庭组'],
      not_logged_in: ['bad', '家庭?'],
      error: ['bad', '家庭?'],
      unknown: ['dim', '家庭?']
    };
    const [cls, label] = map[f.state] || map.unknown;
    chips.push(`<span class="chip chip-inspect ${cls}" title="家庭组: ${esc(f.detail || f.state)}">${esc(label)}</span>`);
  }
  if (ins.payments) {
    const p = ins.payments;
    const map = {
      open: ['warn', '付款 开'],
      closed_or_none: ['ok', '付款 已关'],
      not_logged_in: ['bad', '付款?'],
      error: ['bad', '付款?'],
      unknown: ['dim', '付款?']
    };
    const [cls, label] = map[p.state] || map.unknown;
    chips.push(`<span class="chip chip-inspect ${cls}" title="付款资料: ${esc(p.detail || p.state)}">${esc(label)}</span>`);
  }
  return chips.join('');
}

/* ------------------------------- 母号信息卡（钻取子页头） -------------------------------
 * 钻进母号后替换树形展开的全部职能：面包屑 + 母号状态一览 + 母号级操作 + 子号管理入口。
 * 动作按钮全部走 data-* 契约（与行/抽屉同一套 sharedActionClick），不另造轮子。 */
function renderMasterCard() {
  const box = $('#master-card');
  if (!box) return;
  const g = drillGroup();
  const impBtn = $('#btn-import');
  if (impBtn) impBtn.textContent = g ? '拉子号' : '导入账号';
  if (!g) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const m = g.master;
  const power = m.live
    ? `<button class="btn mini" data-act="close" data-id="${esc(m.id)}">关闭母号</button>`
    : `<button class="btn mini" data-act="launch" data-id="${esc(m.id)}">母号启动</button>`;
  const mcSub = m.label || m.statusDetail || '';
  box.innerHTML = `
    <div class="mc-crumb"><button class="link" data-back-masters>‹ 母号列表</button><span class="mc-crumb-sep">/</span><span class="mc-crumb-here">${esc(m.email)}</span></div>
    <div class="mc-main">
      <div class="mc-id">
        <div class="mc-line1">${roleBadge(m, 'master')}${subscriptionBadge(m, 'master', g)}${slotBadge(m, g.children || [])}${inspectBadges(m)}${statusChip(m)}</div>
        ${mcSub ? `<div class="mc-line2 dim">${esc(mcSub)}</div>` : ''}
      </div>
      <div class="mc-actions">
        ${power}
        <button class="btn mini" data-act="login" data-id="${esc(m.id)}">母号登录</button>
        <button class="btn mini" data-open-bind-roxy="${esc(m.id)}" title="按窗口名称指定 Roxy 浏览器中已有的子号容器窗口，并自动关联已登录账号">${m.childrenProfileName ? `Roxy: ${esc(truncate(m.childrenProfileName, 18))}` : '指定Roxy窗口'}</button>
        <button class="btn mini" data-act="containerscan" data-id="${esc(m.id)}" title="通过协议主动扫描当前子号容器窗内处于登录状态的账号，自动刷新各子号在线/掉登状态">扫描登录态</button>
        <button class="btn mini" data-act="familysync" data-id="${esc(m.id)}" title="只刷新家庭组成员名单与待处理邀请（渲染态 DOM 复核），不跑登录侦察其余项">同步成员</button>
        <button class="btn mini" data-detail="${esc(m.id)}">母号详情</button>
      </div>
    </div>
`;
  box.hidden = false;
}

/* --------------------------- 未纳管家庭成员（母号子页） ---------------------------
 * 子号表格只显示系统纳管的子号；但家庭里可能有从未录入系统的成员。
 * 钻取子页把它们单列一区——对账依据 inspect.memberRefs 邮箱，
 * 剔除已被纳管的（在上面的表格里）和踢出台账里的（侦察可能滞后）。 */
function renderUnmanaged() {
  const box = $('#unmanaged-box');
  if (!box) return;
  const g = drillGroup();
  if (!g || state.q) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const m = g.master;
  const refs = m.inspect?.family?.memberRefs || [];
  const managed = new Set((g.children || []).map((c) => normEmail(c.email)));
  const kicked = new Set((m.familyKicks || []).map((k) => normEmail(k.email)));
  const rows = refs.filter((r) => {
    const ne = normEmail(r.email);
    if (ne && managed.has(ne)) return false;
    if (ne && kicked.has(ne)) return false;
    return true;
  });
  /* 踢出台账与未纳管区同居一箱：移除不可逆，谁被踢/何时/协议还是 UI 必须一眼可回溯 */
  const kicks = Array.isArray(m.familyKicks) ? m.familyKicks : [];
  if (!rows.length && !kicks.length) {
    box.hidden = true;
    box.innerHTML = '';
    return;
  }
  const umHtml = rows.length
    ? `<div class="um-head">家庭成员 · 未纳管（${rows.length}）<span class="dim" style="font-weight:normal">——在家庭组里但系统没有凭据，补充后才能自动化</span></div>
    ${rows
      .map((r) => {
        const email = (r.email || '').toLowerCase();
        const idLine = email
          ? `<span class="um-email">${esc(email)}</span>`
          : '<span class="um-email dim">邮箱未采集（跑一遍核对可补）</span>';
        return `<div class="um-row">
          <span class="um-id">${idLine}<span class="dim" style="font-size:10px">${esc(r.name || '')}</span></span>
          <span class="um-ops">
            <button class="btn mini" data-um-supp="${esc(r.name || '')}" data-um-email="${esc(email)}" title="粘贴该成员账号凭据，纳管为本母号子号">补充纳管</button>
            <button class="btn mini danger" data-um-kick="${esc(r.name || '')}" data-um-href="${esc(r.href || '')}" title="从家庭组移除（协议优先，全自动）">踢出</button>
          </span>
        </div>`;
      })
      .join('')}`
    : '';
  const kickHtml = kicks.length
    ? `<div class="um-head" style="margin-top:${rows.length ? '10px' : '0'}">踢出历史（${kicks.length}）</div>
    ${kicks
      .slice(0, 20)
      .map(
        (k) =>
          `<div class="um-row kick-row"><span class="um-id"><span class="um-email" style="text-decoration:line-through;opacity:.75">${esc(
            k.email || k.name || k.memberId || '?'
          )}</span><span class="dim" style="font-size:10px">${esc(k.name && k.name !== k.email ? k.name : '')}</span></span><span class="role-tag" title="${
            k.method === 'protocol' ? '协议注入移除' : 'UI 流程移除'
          }">${esc(fmtTime(k.at))} · ${k.method === 'protocol' ? '协议' : 'UI'}</span></div>`
      )
      .join('')}`
    : '';
  box.innerHTML = umHtml + kickHtml;
  box.hidden = false;
}

/* 外部使用视图（2026-12-14）：扁平只读表——不进树模型，行内唯一动作「移出外部」。
   勾选/批量/钻取/母号信息卡全部不适用（这批号不参与系统交互）。 */
function renderExternalRows() {
  const tbody = $('#rows');
  const span = colKeys().length;
  const mc = $('#master-card'); if (mc) mc.hidden = true;
  const um = $('#unmanaged-box'); if (um) um.hidden = true;
  const list = state.externalAccounts || [];
  if (!list.length) {
    tbody.innerHTML = `<tr><td colspan="${span}" class="empty">没有外部使用账号——导出时点「导出并标记外部」交付的号会出现在这里（不参与批量/拉子号/自动化）</td></tr>`;
    return;
  }
  tbody.innerHTML = list
    .map(
      (a) => `<tr class="tree-row ext-row" data-id="${esc(a.id)}">
        <td class="c-check"></td>
        <td class="tree-account">${accountCell(a, 'plain', null)}
          <div class="dim" style="font-size:10px;margin-top:2px">外部使用${a.externalBy ? ` · ${esc(a.externalBy)}` : ''}${a.externalAt ? ` · ${esc(fmtTime(a.externalAt))}` : ''}</div></td>
        <td>${statusChip(a)}</td>
        <td class="mono">${esc(a.proxyMasked || '')}</td>
        <td>${fingerprintCell(a.fingerprint)}</td>
        <td><span class="dim">${a.agy?.refreshToken ? '已授权' : '未授权'}${a.agy?.unlock?.state ? ` · ${esc(a.agy.unlock.state)}` : ''}</span></td>
        <td class="c-actions"><button class="btn mini" data-unext="${esc(a.id)}" title="移出外部标记，拉回系统视野（恢复参与批量/拉子号/自动化）">移出外部</button></td>
      </tr>`
    )
    .join('');
}

function renderRows() {
  const tbody = $('#rows');
  const span = colKeys().length;
  if (state.viewExternal) {
    renderExternalRows();
    renderHead();
    return;
  }
  const rows = buildRows();
  renderMasterCard();
  renderUnmanaged();
  if (!rows.length) {
    const g = drillGroup();
    const allKidsLen = g ? (g.children || []).length : 0;
    const msg =
      state.importedFilter
        ? `导入人「${state.importedFilter === 'none' ? '系统自动建档' : channelUserName(state.importedFilter)}」名下没有账号——点筛选条上的 × 可看全部`
        : state.filter || state.q
        ? '没有匹配的账号'
        : g && state.hideDead && allKidsLen > 0
          ? `该母号下的 ${allKidsLen} 个子号均为死号/跳人机，已被过滤隐藏（点上方「隐藏死号/人机」可查看）`
          : g
            ? '还没有子号——点右上角「拉子号」从子号列表勾选，或信息卡上的「指定Roxy窗口」'
            : state.roleAware
              ? '还没有母号，点右上角「导入账号」'
              : '还没有账号，点右上角「导入账号」';
    tbody.innerHTML = `<tr><td colspan="${span}" class="empty">${msg}</td></tr>`;
    renderHead();
    return;
  }
  tbody.innerHTML = rows
    .map((desc) => {
      if (desc.kind === 'sep') {
        return `<tr class="tree-sep"><td colspan="${span}">
          <button class="tree-sep-btn" data-sep-toggle="1">${desc.open ? '▾' : '▸'} 未分组（${desc.count}）</button>
        </td></tr>`;
      }
      const acc = desc.acc;
      const cls = ['tree-row', `tree-row-${desc.kind}`];
      return `<tr class="${cls.join(' ')}" data-id="${esc(acc.id)}"${
        desc.group?.master?.id ? ` data-parent="${esc(desc.group.master.id)}"` : ''
      }>${cellsFor(acc, desc)}</tr>`;
    })
    .join('');

  renderHead();
}

/* ------------------------------- 渲染：任务 / 总览 ------------------------------- */
function renderJobs() {
  const jobs = state.jobs || [];
  const byId = new Map(state.accounts.map((a) => [a.id, a.email]));
  $('#jobs').innerHTML =
    jobs
      .slice(0, 40)
      .map(
        (j) => `<div class="job ${esc(j.state)}">
        <span class="dot"></span>
        <div>${esc(byId.get(j.accountId) || j.accountId)} · ${esc(j.action)}
          ${j.state === 'review' || j.error || (j.state === 'done' && (j.action === 'containerscan' || j.action === 'childenv') && j.result?.detail) ? `<span class="dim">— ${esc(String(j.error || j.result?.detail || '待核对').slice(0, 80))}</span>` : ''}
          ${manualPromptHtml(j, esc)}
        </div>
        <span class="dim">${j.manual ? '待人工' : j.state === 'review' ? '待核对' : esc(j.state)}${j.endedAt && j.startedAt ? ` ${((j.endedAt - j.startedAt) / 1000).toFixed(1)}s` : ''}</span>
      </div>`
      )
      .join('') || '<div class="job empty-job"><span>暂无任务</span></div>';

  const rt = state.runtime || {};
  $('#runtime').textContent = `运行 ${rt.active || 0} · 排队 ${rt.queued || 0} · 完成 ${rt.done || 0} · 失败 ${rt.failed || 0}${rt.review ? ` · 待核对 ${rt.review}` : ''}`;
  redrawContainer();
}

/* 批量按钮按钻取上下文显隐：母号外层隐藏子号专属家庭批量操作；钻入子页或搜索勾选了子号时显示 */
function syncBatchCtx() {
  const hasSelectedChild = (state.accounts || []).some((a) => state.selected.has(a.id) && roleOf(a) === 'child');
  const ctx = drillGroup() || (state.q && hasSelectedChild) ? 'child' : 'master';
  $$('[data-batch][data-ctx]').forEach((b) => {
    b.hidden = b.dataset.ctx !== ctx;
  });
}

function syncHideDeadBtn() {
  const btn = $('#btn-hide-dead');
  if (!btn) return;
  const g = !state.q ? drillGroup() : null;
  const scopeList = g ? g.children || [] : state.accounts || [];
  const deadCount = scopeList.filter(isDeadOrCaptchaChild).length;
  const suffix = deadCount > 0 ? ` (${deadCount})` : '';
  btn.classList.toggle('is-on', state.hideDead);
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', state.hideDead ? 'true' : 'false');
  btn.textContent = `${state.hideDead ? '✓ ' : ''}隐藏死号/人机${suffix}`;
}

function syncBatchDeadBtn() {
  const btn = $('#btn-batch-dead');
  if (!btn) return;
  const picked = (state.accounts || []).filter((a) => state.selected.has(a.id));
  const allDead = picked.length > 0 && picked.every((a) => a.screen?.state === 'dead' || a.status === 'dead');
  btn.textContent = allDead ? '解除死号' : '标死号';
}

function syncHideNoSubBtn() {
  const btn = $('#btn-hide-nosub');
  if (!btn) return;
  const allMasters = (state.model?.tree || []).map((g) => g.master).filter(Boolean);
  const pool = allMasters.length ? allMasters : (state.accounts || []).filter((a) => roleOf(a) === 'master');
  const noSubCount = pool.filter(isNoSubMaster).length;
  const suffix = noSubCount > 0 ? ` (${noSubCount})` : '';
  btn.classList.toggle('is-on', state.hideNoSub);
  if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', state.hideNoSub ? 'true' : 'false');
  btn.textContent = `${state.hideNoSub ? '✓ ' : ''}隐藏无订阅/封禁母号${suffix}`;
}

/* 归属筛选条（2026-12-14）：渠道页点行 / 导入人下拉选中后，在账号页显示一枚
   「只看 xxx × 」chip——不做成隐形的后台过滤，否则用户看不出列表为什么变短了。 */
function channelUserName(id) {
  if (id === 'pool') return '公共池（未归属）';
  const u = (state.userCache?.users || []).find((x) => x.id === id);
  return u?.email || id;
}

function syncScopeChip() {
  const el = $('#scope-chip');
  if (!el) return;
  const parts = [];
  if (state.importedFilter) {
    parts.push(`导入人：${state.importedFilter === 'none' ? '系统自动建档' : channelUserName(state.importedFilter)}`);
  }
  if (!parts.length) {
    el.hidden = true;
    el.textContent = '';
    return;
  }
  el.hidden = false;
  el.innerHTML = `<span class="filter-chip-txt">${esc(parts.join(' · '))}</span><button class="filter-chip-x" type="button" data-clear-scope="1" title="清除归属筛选" aria-label="清除筛选">×</button>`;
}

/** 清除导入人筛选并重拉列表 */
function clearScopeFilters() {
  state.importedFilter = '';
  const sel = $('#imported-filter');
  if (sel) sel.value = '';
  state.selected.clear();
  syncScopeChip();
  loadAccounts();
}

function renderAll() {
  if (state.hideNoSub && state.masterView) {
    const curG = findGroup(state.masterView);
    if (curG && isNoSubMaster(curG.master)) {
      state.masterView = null;
      state.selected.clear();
    }
  }
  pruneSelection();
  syncHideNoSubBtn();
  syncHideDeadBtn();
  syncBatchDeadBtn();
  syncBatchCtx();
  syncScopeChip();
  renderRows();
  renderJobs();
  const n = state.selected.size;
  const sel = $('#sel-info');
  if (sel) {
    sel.textContent = n ? `已选 ${n}` : '批量 · 当前可见';
    sel.classList.toggle('active', n > 0);
  }
  /* 外部视图=只读档案区：批量工具栏整体隐藏（这批号不参与任何批量/自动化） */
  const tb = $('.tb-batch');
  if (tb) tb.hidden = Boolean(state.viewExternal);
}

/* ------------------------------- 日志 ------------------------------- */
function appendLog(entry) {
  const box = $('#logs');
  const div = document.createElement('div');
  div.className = `log ${entry.level}`;
  const t = new Date(entry.ts).toLocaleTimeString('zh-CN', { hour12: false });
  div.innerHTML = `<span class="t">${t}</span> <span class="m">${esc(entry.msg)}</span>`;
  box.appendChild(div);
  if (++state.logLines > 500) {
    box.removeChild(box.firstChild);
    state.logLines--;
  }
  box.scrollTop = box.scrollHeight;
}

/* ------------------------------- 数据加载（含降级） ------------------------------- */
let refreshTimer = null;
function scheduleRefresh(delay = 350) {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(loadAccounts, delay);
}

function flattenResponse(data) {
  if (!state.serverTree) return Array.isArray(data.accounts) ? data.accounts : [];
  const out = [];
  for (const g of data.tree) {
    const master = g.master || g;
    if (master && master.id) out.push(master);
    for (const c of g.children || []) if (c && c.id) out.push(c);
  }
  for (const s of Array.isArray(data.standalone) ? data.standalone : []) if (s && s.id) out.push(s);
  if (!out.length && Array.isArray(data.accounts)) return data.accounts;
  return out;
}

async function loadAccounts() {
  const params = new URLSearchParams();
  params.set('tree', '1'); // 新契约：树形数据
  if (state.filter) params.set('status', state.filter);
  if (state.q) params.set('q', state.q);
  if (state.viewExternal) params.set('external', '1');
  if (state.importedFilter) params.set('importedBy', state.importedFilter);

  let data = null;
  try {
    data = await api(`/api/accounts?${params}`);
  } catch {
    data = null; // 服务端还没有 tree 参数路由 → 走老接口
  }
  if (!data || (!Array.isArray(data.tree) && !Array.isArray(data.accounts))) {
    const p2 = new URLSearchParams();
    if (state.filter) p2.set('status', state.filter);
    if (state.q) p2.set('q', state.q);
    data = await api(`/api/accounts?${p2}`);
  }

  state.serverTree = Array.isArray(data.tree);
  state.treeData = state.serverTree ? data.tree : [];
  state.standaloneData = state.serverTree && Array.isArray(data.standalone) ? data.standalone : [];
  state.accounts = flattenResponse(data);
  state.externalAccounts = state.viewExternal ? (Array.isArray(data.accounts) ? data.accounts : []) : [];
  state.runtime = data.runtime || {};
  if (Array.isArray(data.jobs)) state.jobs = data.jobs;

  rebuildModel();
  pruneSelection();
  if (state.masterView && !state.model.tree.some((g) => g.master.id === state.masterView)) {
    state.masterView = null;
  }
  renderAll();
}

async function loadInitialLogs() {
  try {
    const { logs } = await api('/api/logs');
    logs.forEach(appendLog);
  } catch {
    /* ignore */
  }
}

/* 浏览器模式的显示名：键集合必须与 src/proxy-plan.js#MODES 一致（sidecar/edge/chrome/chromium/attach）。
 * 用途不是装饰：配置里写着 edge 而下拉里没有 value="edge" 的 option 时，浏览器会把 select.value
 * 静默置空 —— 界面上就成了「模式是空的」，保存回去还会把 edge 洗掉。这里补齐 option 再赋值。 */
const MODE_LABEL = {
  roxy: 'Roxy 指纹浏览器（推荐）',
  sidecar: 'Sidecar 真实 Chrome',
  edge: 'edge（真实 Edge，CDP 接管）',
  chrome: 'Playwright 托管 Chrome',
  chromium: '内置 Chromium',
  attach: '接入已有 CDP 端点',
  ads: 'AdsPower 指纹浏览器'
};

function applyBrowserMode(mode) {
  const el = $('#cfg-mode');
  if (!el) return;
  const want = String(mode || '');
  const has = Array.prototype.slice.call(el.options).some((o) => o.value === want);
  if (want && !has) {
    const opt = document.createElement('option');
    opt.value = want;
    opt.textContent = MODE_LABEL[want] || want;
    el.appendChild(opt);
  }
  el.value = want;
}

async function loadConfig() {
  const data = await api('/api/config');
  state.config = data.config;
  state.meta = data.meta;
  $('#cfg-concurrency').value = data.config.maxConcurrentInstances;
  applyBrowserMode(data.config.browserMode);
  $('#cfg-headless').checked = Boolean(data.config.headless);
  if ($('#cfg-roxy-base')) $('#cfg-roxy-base').value = data.config.roxy?.baseUrl || '';
  if ($('#cfg-roxy-key')) $('#cfg-roxy-key').value = data.config.roxy?.apiKey || '';
  $('#cfg-ads-base').value = data.config.adspower?.baseUrl || '';
  $('#cfg-ads-key').value = data.config.adspower?.apiKey || '';
  $('#cfg-proxy-upstream').value = data.config.proxy?.upstream || '';
  $('#cfg-proxy-maxper').value = data.config.proxy?.maxAccountsPerProxy ?? 3;
  $('#cfg-keep').checked = Boolean(data.config.keepBrowserOpenOnError);
  const ap = data.config.autoProbe || {};
  if ($('#cfg-autoprobe-enabled')) {
    $('#cfg-autoprobe-enabled').checked = ap.enabled !== false;
    $('#cfg-autoprobe-interval').value = ap.intervalMin ?? 60;
    $('#cfg-autoprobe-clean').checked = ap.autoClean !== false;
    /* 上次巡检状态（server meta.autoProbe） */
    const st = data.meta?.autoProbe || {};
    $('#autoprobe-status').textContent = st.lastAt
      ? `上次巡检 ${fmtTime(st.lastAt)}：入队 ${st.queued ?? 0}${st.directDeleted ? ` · 直删 ${st.directDeleted}` : ''}${st.kicked ? ` · 协议踢出 ${st.kicked}` : ''}${st.error ? ` · 失败 ${st.error}` : ''}`
      : '尚未巡检';
  }
  const ai = data.config.autoImport || {};
  if ($('#cfg-autoimport-enabled')) {
    $('#cfg-autoimport-enabled').checked = Boolean(ai.enabled);
    $('#cfg-autoimport-scope').value = ai.scope || 'all';
    /* 在跑的流水线任务数：自动入队的 login/agauth/gcpunlock */
    const chainActs = new Set(['login', 'agauth', 'gcpunlock']);
    const running = (state.jobs || []).filter((j) => chainActs.has(j.action) && j.params?.auto && (j.state === 'queued' || j.state === 'running')).length;
    $('#autoimport-status').textContent = running ? `流水线进行中：${running} 个自动任务在队/在跑` : '当前无流水线任务';
  }
  const aa = data.config.autoAssign || {};
  if ($('#cfg-autoassign-enabled')) {
    $('#cfg-autoassign-enabled').checked = Boolean(aa.enabled);
    $('#cfg-autoassign-per').value = aa.perMaster ?? 1;
    const st = data.meta?.autoAssign || {};
    $('#autoassign-status').textContent = st.lastAt
      ? `上轮 ${fmtTime(st.lastAt)}：${st.masters ?? 0} 个母号各分席（共拉 ${st.assigned ?? 0}）· 跳过 ${st.skipped ?? 0}${st.error ? ` · 异常 ${st.error}` : ''}`
      : '尚未运行（随周期死号清理后接力）';
  }
  /* 自动化·账号自动推送号池（2026-12-14 独立卡）：独立周期默认 1 分钟 */
  const aps = data.config.autoPush || {};
  if ($('#cfg-autopush-enabled')) {
    $('#cfg-autopush-enabled').checked = aps.enabled !== false;
    $('#cfg-autopush-interval').value = aps.intervalMin ?? 1;
    $('#cfg-autopush-proxymode').value = aps.proxyMode || 'keep';
    /* 推送目标下拉：「全部启用的目标」+ config.push.targets 里已配的每个目标 */
    const ts = Object.entries(data.config.push?.targets || {});
    const sel = $('#cfg-autopush-target');
    sel.innerHTML =
      `<option value="all">全部启用的目标${ts.length ? '' : '（暂无——先去设置页配 MatrixRouter）'}</option>` +
      ts.map(([id, t]) => `<option value="${esc(id)}">${esc(id)}${t.enabled === false ? '（已停用）' : ''}${t.baseUrl ? '' : '（未配基址）'}</option>`).join('');
    sel.value = aps.target || aa.pushTarget || 'all'; /* 兼容拆分前 autoAssign.pushTarget */
    const st = data.meta?.autoPush || {};
    $('#autopush-status').textContent = st.lastAt
      ? `上轮 ${fmtTime(st.lastAt)}：入库 ${st.pushed ?? 0} · 已存在 ${st.duplicated ?? 0} · 失败 ${st.failed ?? 0}${st.skipped ? ` · 无目标跳过 ${st.skipped}` : ''}${st.error ? ` · 异常 ${st.error}` : ''}`
      : '尚未运行';
  }
  $('#cfg-invitees').value = (data.config.family?.invitees || []).join(',');
  $('#cfg-attach').value = data.config.attachEndpoint || '';
  const sms = data.config.sms || {};
  if ($('#cfg-sms-enabled')) {
    $('#cfg-sms-enabled').checked = Boolean(sms.enabled);
    $('#cfg-sms-key').value = sms.apiKey || '';
    $('#cfg-sms-service').value = sms.service || 'go';
    $('#cfg-sms-country').innerHTML = `<option value="${sms.country ?? 0}">${sms.country ?? 0} · 当前</option>`;
    $('#cfg-sms-minprice').value = sms.minPrice ?? '';
    $('#cfg-sms-maxprice').value = sms.maxPrice ?? '';
    $('#cfg-sms-timeout').value = Math.round((sms.codeTimeoutMs || 90000) / 1000);
    $('#cfg-sms-numbers').value = sms.maxNumbers ?? 2;
    $('#cfg-sms-cancel').checked = sms.autoCancelOnFail !== false;
    loadSmsCountries(false, sms.country ?? 0);
  }
  const mr = data.config.push?.targets?.matrixrouter || {};
  if ($('#cfg-push-enabled')) {
    $('#cfg-push-enabled').checked = mr.enabled !== false;
    $('#cfg-push-base').value = mr.baseUrl || '';
    $('#cfg-push-token').value = mr.token || '';
    $('#cfg-push-group').value = mr.group || 'shared';
  }
  const bk = data.config.push?.targets?.bykey || {};
  if ($('#cfg-bykey-enabled')) {
    $('#cfg-bykey-enabled').checked = bk.enabled !== false;
    $('#cfg-bykey-base').value = bk.baseUrl || '';
    $('#cfg-bykey-batch').value = bk.batch || '';
    $('#cfg-bykey-user').value = bk.username || '';
    $('#cfg-bykey-pass').value = bk.password || '';
  }
  $('#cfg-meta').textContent = `Node ${data.meta.node} · Chrome ${data.meta.chromeMajor} · 实例 ${data.meta.liveSessions}`;
}

/* ------------------------------- 动作 ------------------------------- */
/**
 * 子号：接受家庭邀请（POST /api/accounts/<id>/familyaccept）。
 * 失败时把返回值里的 state（no_invite / captcha / unknown …）拼进 toast，别只说「失败」。
 */
async function runFamilyAccept(id) {
  try {
    const r = await api(`/api/accounts/${id}/familyaccept`, { method: 'POST', body: { params: {} } });
    const job = r.job || {};
    /* 幂等接口有时同步就带 state；没有就等 job 事件回填 */
    const hint = familyStateHint(job.result || r);
    appendLog({ ts: Date.now(), level: 'info', msg: `已提交 接受邀请 → ${job.id || ''}${hint ? ` [${hint}]` : ''}` });
    toast(`已提交 接受邀请${hint ? `：${hint}` : ''}`, 'ok');
    scheduleRefresh(200);
  } catch (e) {
    const payload = e.payload || {};
    const hint = familyStateHint(payload) || familyStateHint(payload.job?.result || {});
    const detail = payload.detail || payload.error || e.message;
    const msg = `接受邀请失败：${[hint, detail].filter(Boolean).join(' · ')}`;
    appendLog({ ts: Date.now(), level: 'error', msg });
    toast(msg, 'error');
  }
}

/** job 事件里加入家庭（familyaccept）与踢出家庭（familyremove）完成/失败提示 */
function notifyJobOutcome(job) {
  if (!job) return;
  const accEmail = (state.accounts || []).find((a) => a.id === job.accountId)?.email || '';
  if (job.action === 'familyremove') {
    if (job.state === 'done') {
      toast(`${accEmail ? `[${accEmail}] ` : ''}${job.result?.detail || '已完成踢出家庭'}`, 'ok');
    } else if (job.state === 'failed') {
      const detail = job.result?.detail || job.error || '执行失败';
      toast(`${accEmail ? `[${accEmail}] ` : ''}踢出家庭失败：${truncate(detail, 80)}`, 'error');
    }
    return;
  }
  if (job.action !== 'familyaccept') return;
  if (job.state === 'done' && job.result?.state === 'joined') {
    toast(`${accEmail ? `${accEmail} ` : ''}已成功加入家庭组`, 'ok');
    return;
  }
  if (job.state !== 'failed') return;
  const hint = familyStateHint(job.result);
  const detail = job.result?.detail || job.error || '';
  const msg = `${accEmail ? `[${accEmail}] ` : ''}加入家庭失败：${[hint || '未返回 state', detail && truncate(detail, 80)].filter(Boolean).join(' · ')}`;
  appendLog({ ts: Date.now(), level: 'error', msg });
  toast(msg, 'error');
}

/** 生成账号当前 2FA 验证码并复制到剪贴板；按钮上短暂显示验证码与剩余秒数 */
async function copyTotpCode(btn) {
  const id = btn.dataset.totp;
  try {
    const r = await api(`/api/accounts/${id}/totp`);
    const code = r.code;
    if (await copyText(code)) {
      toast(`验证码 ${code} 已复制`, 'ok');
    } else {
      toast(`验证码：${code}（复制失败，请手动抄写）`, 'warn');
    }
    btn.textContent = `${code}`;
    btn.classList.add('ok');
    setTimeout(() => {
      btn.textContent = '2FA';
      btn.classList.remove('ok');
    }, Math.min(Number(r.remaining) || 30, 30) * 1000);
  } catch (e) {
    toast(`获取验证码失败：${e.message}`, 'error');
  }
}

/* ==================== 账号详情抽屉（左侧滑出） ====================
 * 设计动机：概览行承载力有限（曾经一行 12 个按钮），低频操作与
 * 侦察/密钥/代理/指纹/历史等信息全部收进这里。数据用 GET /api/accounts/:id
 * （带 secrets）现取，保证密码/2FA 复制用的是最新值。 */

async function setAccountsDead(ids, dead = true) {
  const cleanIds = [...new Set((ids || []).filter(Boolean))];
  if (!cleanIds.length) {
    toast('请先勾选要操作的账号', 'warn');
    return;
  }
  try {
    const r = await api('/api/accounts/mark-dead', { method: 'POST', body: { ids: cleanIds, dead } });
    if (dead) {
      for (const id of cleanIds) state.selected.delete(id);
    }
    const verb = dead ? '已标记为死号' : '已解除死号标记';
    appendLog({ ts: Date.now(), level: dead ? 'warn' : 'ok', msg: `${verb}（${r.updated || cleanIds.length} 个账号）` });
    toast(`${verb}（${r.updated || cleanIds.length} 个）`, dead ? 'info' : 'ok');
    await loadAccounts();
    if (drawerState.id) await refreshDrawer();
  } catch (e) {
    toast(`${dead ? '标记死号' : '解除死号'}失败：${e.message}`, 'error');
  }
}

/** 行与抽屉共用的动作分发：挂载/解绑/2FA/标死/数据动作统一走 data-* 契约 */
async function sharedActionClick(e) {
  /* QR 人工确认生命周期（2026-12-10）：done/fail 闭环 */
  const qrBtn = e.target.closest('[data-qr-resolve]');
  if (qrBtn) {
    e.stopPropagation();
    const action = qrBtn.dataset.qrResolve;
    if (!confirm(action === 'done' ? '提交扫码结果，等待复核？' : '确认终止本次扫码？')) return;
    const owner = localStorage.getItem('foogle_qr_owner') || '';
    api(`/api/accounts/${qrBtn.dataset.id}/qr-resolve`, { method: 'POST', body: { action, owner } })
      .then(() => { toast(action === 'done' ? '已提交，系统复核中' : '已终止扫码', 'ok'); loadAccounts(); })
      .catch((err) => toast(`操作失败：${err.message}`, 'error'));
    return;
  }
  /* 拉子号入家庭（2026-12-11）：母号视角从子号列表勾选——取代 txt 导入 */
  const pull = e.target.closest('[data-pull-child]');
  if (pull) {
    openPullChild(pull.dataset.pullChild);
    return;
  }
  /* 通用文本复制（2026-12-07 行内凭据直显）：邮箱文本/密码钮都走这个契约 */
  const cpText = e.target.closest('[data-copytext]');
  if (cpText) {
    const text = cpText.dataset.copytext || '';
    copyText(text).then((ok) =>
      ok
        ? toast(`已复制：${text.length > 40 ? text.slice(0, 40) + '…' : text}`, 'ok', 1500)
        : toast('复制失败（剪贴板不可用）', 'error')
    );
    return;
  }
  const bindRoxy = e.target.closest('button[data-open-bind-roxy]');
  if (bindRoxy) {
    openRoxyBindModal(bindRoxy.dataset.openBindRoxy);
    return;
  }
  const unbindRoxy = e.target.closest('button[data-unbind-roxy]');
  if (unbindRoxy) {
    unbindRoxyContainer(unbindRoxy.dataset.unbindRoxy);
    return;
  }
  const rmChild = e.target.closest('button[data-remove-child]');
  if (rmChild) {
    const cid = rmChild.dataset.removeChild;
    const acc = (state.accounts || []).find((a) => a.id === cid) || (drawerState.id === cid ? drawerState.acc : null);
    if (acc) removeSelectedChildren([acc]);
    return;
  }
  const markDead = e.target.closest('button[data-mark-dead]');
  if (markDead) {
    setAccountsDead([markDead.dataset.markDead], true);
    return;
  }
  const unmarkDead = e.target.closest('button[data-unmark-dead]');
  if (unmarkDead) {
    setAccountsDead([unmarkDead.dataset.unmarkDead], false);
    return;
  }
  /* 移出外部标记：拉回系统视野（恢复参与批量/拉子号/自动化） */
  const unext = e.target.closest('button[data-unext]');
  if (unext) {
    const id = unext.dataset.unext;
    const email = (state.externalAccounts || []).find((a) => a.id === id)?.email || id;
    try {
      const r = await api('/api/accounts/external', { method: 'POST', body: { ids: [id], on: false, by: 'manual' } });
      toast(`已移出外部标记：${email}`, 'ok');
      await loadAccounts();
    } catch (err) {
      toast(`操作失败：${err.message}`, 'error');
    }
    return;
  }
  const hardDel = e.target.closest('button[data-hard-del]');
  if (hardDel) {
    const id = hardDel.dataset.hardDel;
    const email = (state.accounts || []).find((a) => a.id === id)?.email || id;
    const kids = (state.accounts || []).filter((a) => a.parentId === id).length;
    if (
      !confirm(
        `真删除母号「${email}」？\n\n· 账号记录从系统删除（不可恢复，假删除请用子号行的假删除）\n· 指纹浏览器窗口一并删除（个人窗+旧子号容器），窗内登录会话随之销毁\n· 占用代理释放回池${kids ? `\n· ${kids} 个子号自动降级为独立号（子号记录与池窗不动）` : ''}`
      )
    ) {
      return;
    }
    try {
      const r = await api(`/api/accounts/${id}`, { method: 'DELETE' });
      const envNote = r.envs?.deletedWindows ? `，已删 ${r.envs.deletedWindows} 个指纹窗口` : '';
      const envErr = r.envs?.errors?.length ? `，${r.envs.errors.length} 个窗口删除失败` : '';
      toast(`已删除 ${email}${envNote}${envErr}`, r.envs?.errors?.length ? 'warn' : 'ok');
      appendLog({ ts: Date.now(), level: 'ok', msg: `真删除母号 ${email}${envNote}${envErr ? `（${r.envs.errors.join('；')}）` : ''}` });
      await loadAccounts();
      scheduleRefresh(300);
    } catch (err) {
      toast(`删除失败：${err.message}`, 'error');
    }
    return;
  }
  const softDel = e.target.closest('button[data-soft-del]');
  if (softDel) {
    const id = softDel.dataset.softDel;
    const acc = (state.accounts || []).find((a) => a.id === id);
    const email = acc?.email || id;
    if (
      confirm(
        `假删除「${email}」？\n\n· 账号从列表消失（记录保留在库中，API 可恢复）\n· Roxy 窗口与窗内登录会话完全不动\n· 占用代理/池槽位会释放回池`
      )
    ) {
      try {
        await api(`/api/accounts/${id}?soft=1`, { method: 'DELETE' });
        toast(`已假删除 ${email}`, 'ok');
        await loadAccounts();
        scheduleRefresh(300);
      } catch (err) {
        toast(`删除失败：${err.message}`, 'error');
      }
    }
    return;
  }
  const totpBtn = e.target.closest('button[data-totp]');
  if (totpBtn) {
    copyTotpCode(totpBtn);
    return;
  }
  const btn = e.target.closest('button[data-act]');
  if (btn) runAction(btn.dataset.id, btn.dataset.act);
}

const drawerState = { id: null, acc: null, revision: 0, submitting: null, picker: new ContainerSelection() };

async function openDrawer(id) {
  drawerState.id = id;
  drawerState.acc = null;
  drawerState.submitting = null;
  drawerState.picker.sync(null, []);
  $('#drawer-mask').hidden = false;
  $('#drawer').hidden = false;
  $('#drawer-email').textContent = '加载中…';
  $('#drawer-badges').innerHTML = '';
  $('#drawer-body').innerHTML = '<div class="empty-hint">正在拉取账号详情…</div>';
  await refreshDrawer(true);
}

function closeDrawer() {
  drawerState.id = null;
  drawerState.acc = null;
  drawerState.submitting = null;
  drawerState.picker.sync(null, []);
  drawerState.revision++;
  $('#drawer-mask').hidden = true;
  $('#drawer').hidden = true;
}

/** 撤回待处理邀请：二次确认后提交 familycancel（params.emails 精准撤单，协议 fijTGe 免重验证） */
async function cancelInvitation(masterId, email, btn) {
  if (!masterId || !email) return;
  const ok = confirm(`确定撤回发给「${email}」的家庭邀请吗？\n\n撤回后该邮箱的待处理邀请即刻失效（可之后重新邀请）。`);
  if (!ok) return;
  try {
    btn.disabled = true;
    const r = await api(`/api/accounts/${masterId}/familycancel`, {
      method: 'POST',
      body: { params: { emails: [email] } }
    });
    toast(`已提交撤回「${email}」邀请任务`, 'ok');
    appendLog({ ts: Date.now(), level: 'info', msg: `familycancel 已提交 → ${r.job?.id || ''}（目标 ${email}）` });
    scheduleRefresh(200);
  } catch (e) {
    btn.disabled = false;
    toast(`提交撤回失败：${e.message}`, 'error');
  }
}

/** 踢出成员：二次确认后提交 familyremove 动作。destructive 操作，confirm 文案说清后果 */
async function kickMember(masterId, name, href, btn) {
  if (!masterId) return;
  const ok = confirm(
    `确定把「${name}」踢出家庭组吗？\n\n移除后该成员会失去家庭共享权益（Google 会发邮件通知对方）。\n移除过程需要过 Google 的密码+2FA 重验证门，全自动。`
  );
  if (!ok) return;
  try {
    btn.disabled = true;
    const r = await api(`/api/accounts/${masterId}/familyremove`, {
      method: 'POST',
      body: { params: { memberName: name, memberHref: href } }
    });
    toast(`已提交移除「${name}」任务`, 'ok');
    appendLog({ ts: Date.now(), level: 'info', msg: `familyremove 已提交 → ${r.job?.id || ''}（目标 ${name}）` });
    scheduleRefresh(200);
  } catch (e) {
    btn.disabled = false;
    toast(`提交移除失败：${e.message}`, 'error');
  }
}

/** 反重力：手动登记 refresh token（有现成 RT 时跳过 OAuth 授权动作） */
async function saveAgyRt(accountId, rt, btn) {
  rt = String(rt || '').trim();
  if (rt.length < 20) return toast('refresh_token 太短，检查是否粘贴完整', 'warn');
  try {
    btn.disabled = true;
    await api(`/api/accounts/${accountId}/agy-token`, { method: 'POST', body: { refreshToken: rt } });
    toast('反重力 refresh token 已登记', 'ok');
    refreshDrawer();
  } catch (e) {
    btn.disabled = false;
    toast(`登记失败：${e.message}`, 'error');
  }
}

/** 补充子号资料弹窗：邮箱可从侦察 memberRefs 预填，粘贴行自动拆分四字段 */
function openSupplement(masterId, memberName, memberEmail) {
  if (!masterId) return;
  $('#supp-member-info').textContent = `成员：${memberName || '未知'}${memberEmail ? `（${memberEmail}）` : ''} —— 保存后挂到当前母号门下`;
  $('#supp-paste').value = '';
  $('#supp-email').value = memberEmail || '';
  $('#supp-password').value = '';
  $('#supp-recovery').value = '';
  $('#supp-totp').value = '';
  $('#modal-supplement').dataset.masterId = masterId;
  $('#modal-supplement').dataset.memberName = memberName || '';
  $('#modal-supplement').hidden = false;
  ($('#supp-paste')).focus();
}

function bindSupplement() {
  // 粘贴即拆：email----password----recovery----totp（| 分隔也认，跟导入解析器同 tolerance）
  $('#supp-paste').addEventListener('input', () => {
    const v = $('#supp-paste').value.trim();
    if (!v) return;
    const parts = v.includes('----') ? v.split('----') : v.split('|');
    if (parts.length >= 2) {
      $('#supp-email').value = (parts[0] || '').trim().toLowerCase();
      $('#supp-password').value = (parts[1] || '').trim();
      if (parts.length >= 3) $('#supp-recovery').value = (parts[2] || '').trim();
      if (parts.length >= 4) $('#supp-totp').value = (parts[3] || '').trim();
    }
  });
  $('#btn-supp-save').onclick = async () => {
    const masterId = $('#modal-supplement').dataset.masterId;
    const body = {
      email: $('#supp-email').value.trim().toLowerCase(),
      password: $('#supp-password').value.trim(),
      recovery: $('#supp-recovery').value.trim(),
      totp: $('#supp-totp').value.trim(),
      memberName: $('#modal-supplement').dataset.memberName || ''
    };
    if (!body.email.includes('@')) return toast('邮箱不能为空', 'warn');
    if (!body.password) return toast('密码不能为空——登录和接受邀请都要用', 'warn');
    try {
      $('#btn-supp-save').disabled = true;
      const r = await api(`/api/accounts/${masterId}/supplement-child`, { method: 'POST', body });
      toast(`${body.email} 已纳管（${r.created ? '新建' : '更新'}）`, 'ok');
      $('#modal-supplement').hidden = true;
      scheduleRefresh(200);
      refreshDrawer();
    } catch (e) {
      toast(`保存失败：${e.message}`, 'error');
    } finally {
      $('#btn-supp-save').disabled = false;
    }
  };
}

async function refreshDrawer(initial = false) {
  const id = drawerState.id;
  if (!id) return;
  const revision = ++drawerState.revision;
  try {
    const r = await api(`/api/accounts/${id}`);
    if (drawerState.id !== id || drawerState.revision !== revision) return;
    drawerState.acc = r.account;
    renderDrawer(r.account);
  } catch (e) {
    if ((initial || !drawerState.acc) && drawerState.id === id && drawerState.revision === revision) {
      $('#drawer-body').innerHTML = `<div class="empty-hint">加载失败：${esc(e.message)}</div>`;
    }
  }
}

function redrawContainer() {
  const root = $('#drawer-container'), acc = drawerState.acc;
  if (!root || !acc || acc.id !== drawerState.id || acc.role !== 'master') return;
  const html = containerMarkup(acc, drawerState.picker, state.jobs, esc, Boolean(drawerState.submitting), { hideDead: state.hideDead });
  if (root.lastMarkup === html) return;
  root.innerHTML = root.lastMarkup = html;
  const all = $('[data-container-all]', root);
  if (all) all.indeterminate = all.dataset.partial === '1';
}

async function runContainerBatch(action) {
  const parent = drawerState.id, ids = drawerState.picker.ids();
  if (parent !== drawerState.picker.parentId || !ids.length || drawerState.submitting) return;
  const request = Symbol();
  drawerState.submitting = request;
  redrawContainer();
  try {
    const r = await api(`/api/accounts/${parent}/container-batch`, { method: 'POST', body: { action, ids } });
    const skipped = r.skipped || [];
    const why = [...new Set(skipped.map(item => item.reason))].join('、');
    toast(`${action === 'login' ? '登录' : 'Cloud Shell'}：已排队 ${r.queued} 个${skipped.length ? `，跳过 ${skipped.length} 个（${why}）` : ''}`, r.queued ? 'ok' : 'warn');
    scheduleRefresh(100);
  } catch (e) { toast(`未能提交：${e.message}`, 'error'); }
  finally { if (drawerState.submitting === request) { drawerState.submitting = null; redrawContainer(); } }
}

async function answerContainerJob(btn) {
  const { containerParent: parent, containerJob: job, containerAnswer: answer } = btn.dataset;
  btn.disabled = true;
  try {
    await api(`/api/accounts/${parent}/container-jobs/${job}/answer`, { method: 'POST', body: { answer } });
    toast(answer === 'done' ? '已提交复核，请看任务结果' : '已跳过此号');
  } catch (e) { toast(e.message, 'warn'); }
  finally { btn.disabled = false; scheduleRefresh(100); }
}

async function copyDrawerSecret(key) {
  const acc = drawerState.acc;
  if (!acc) return;
  const val = acc[key];
  if (!val) return toast('该字段为空', 'warn');
  const names = { password: '密码', recovery: '恢复邮箱', totp: '2FA 密钥', proxy: '代理' };
  if (await copyText(val)) {
    toast(`${names[key] || key}已复制`, 'ok');
  } else {
    toast(`复制失败，请手动抄写`, 'warn');
  }
}

/** 抽屉里的完整动作矩阵——就是精简前 row 上的那套，带全部分组与禁用逻辑 */
function drawerActions(acc) {
  const b = (act, label, cls = '') =>
    `<button class="btn mini ${cls}" data-act="${act}" data-id="${esc(acc.id)}">${label}</button>`;
  const isChild = roleOf(acc) === 'child';
  const isMaster = roleOf(acc) === 'master';
  const inviteState = String(acc?.inviteState || '').toLowerCase();

  const session = [
    b('launch', '启动'),
    b('close', '关闭'),
    b('focus', '置前')
  ];

  const auth = [b('login', '登录'), b('verify', '核对'), b('proxy-check', '测代理')];
  if (acc.hasTotp) {
    auth.push(`<button class="btn mini" data-totp="${esc(acc.id)}" title="生成当前 2FA 验证码并复制到剪贴板">2FA</button>`);
  }
  // 容器子号的「复核/标死号」紧挨在下方「人机检测」分区里，此处不重复渲染
  if (!(isChild && acc.parentId)) {
    const isDead = acc.screen?.state === 'dead' || acc.status === 'dead';
    auth.push(
      isDead
        ? `<button class="btn mini" data-unmark-dead="${esc(acc.id)}" title="解除死号标记，恢复正常可操作状态">解除死号</button>`
        : `<button class="btn mini danger" data-mark-dead="${esc(acc.id)}" title="手动指定该账号为死号（禁用凭据动作，子号默认自动隐藏）">标为死号</button>`
    );
  }

  const family = [];
  if (isChild) {
    const joined = inviteState === 'joined';
    if (acc.parentId) {
      family.push(`<button class="btn mini" data-act="family" data-id="${esc(acc.id)}"${
        joined ? ' disabled' : ''
      } title="${esc(joined ? '已加入家庭组' : '连续执行：由所属母号发送邀请 → 本子号自动接受并加入家庭组')}">邀请并加入</button>`);
      family.push(`<button class="btn mini danger" data-act="familyremove" data-id="${esc(acc.id)}" title="从所属母号家庭组移除本子号（若处于待接受邀请则自动取消邀请）">踢出家庭</button>`);
      family.push(`<button class="btn mini danger" data-remove-child="${esc(acc.id)}" title="将该子号从母号的子号列表及系统中移除（同步容器时不再自动拉回）">移除子号</button>`);
    } else {
      family.push(`<button class="btn mini" data-act="familyaccept" data-id="${esc(acc.id)}"${
        joined ? ' disabled' : ''
      } title="${esc(acceptTitleFor(inviteState))}">接受邀请</button>`);
      family.push(`<button class="btn mini danger" data-remove-child="${esc(acc.id)}" title="将该子号从系统中移除">移除子号</button>`);
    }
  } else if (!isMaster) {
    // 独立号保留邀请入口；母号的「邀请并加入 / 踢出家庭」统一在下方「子号容器」勾选子号操作，避免重复
    family.push(b('family', '邀请并加入'));
  }
  family.push(b('payments', '关闭付款资料'));

  /* 池扫描（2026-12-07 池化）：非母号可扫——扫的是所属池容器全部会话并对账池成员 */
  if (!isMaster && acc.poolContainerId) {
    session.push(`<button class="btn mini" data-act="containerscan" data-id="${esc(acc.id)}" title="协议扫描所属池容器窗内登录态，自动刷新全部池成员在线/掉登状态">扫描池登录态</button>`);
  }

  /* 池容器（2026-12-07 池化）：子号专属——入池分配/出池回落 */
  const pool = [];
  if (isChild) {
    if (acc.poolContainerId) {
      pool.push(`<button class="btn mini danger" data-pool-unassign="${esc(acc.id)}" title="清除池容器归属，回落母号容器/独立窗旧模型（不动已有会话）">出池</button>`);
    } else {
      pool.push(`<button class="btn mini" data-pool-assign="${esc(acc.id)}" title="分配到池容器集群（容量 10/窗，超容自动新开容器）">入池</button>`);
    }
  }

  const grp = (title, btns) => `<div class="kv"><span class="k">${title}</span><div class="drawer-actions">${btns.join('')}</div></div>`;
  return `<div class="drawer-sec"><div class="drawer-sec-title">操作</div>${
    grp('会话', session) + grp('登录检查', auth) + grp('家庭支付', family) + (pool.length ? grp('池容器', pool) : '')
  }</div>`;
}

/** 反重力/GCP 解锁分区：授权 + 解锁GCP。unlock/shell/requestProbe 收敛成同一份状态，避免“已解锁+云待验证”冲突。 */
function drawerAgy(acc) {
  const agy = acc.agy || {};
  const {
    hasRt, un, req, sh, unlocked, verifyNeeded, banned, blocked, pending, state: lockState,
    cls: lockCls, label: lockLabel, detail: lockDetail
  } = agyUnlockSummary(acc);
  const [cls, label] = !hasRt
    ? ['dim', '未授权']
    : agy.state === 'unauthorized'
      ? ['bad', '授权已失效 · 需重跑']
      : banned
        ? ['bad', '已授权 · 已封禁']
        : ['ok', '已授权'];
  const authStat = agy.lastAuthStats;
  const meta = [
    agy.checkedAt ? `探测于 ${fmtTime(agy.checkedAt)}` : '',
    !agy.checkedAt && agy.authorizedAt ? `授权于 ${fmtTime(agy.authorizedAt)}` : '',
    authStat?.totalMs != null
      ? `耗时 ${(authStat.totalMs / 1000).toFixed(1)}s · 请求 ${authStat.browserRequests ?? 0}+${(authStat.nodeCalls || []).length} 次`
      : ''
  ].filter(Boolean).join(' · ');
  const unlockTitle = !hasRt
    ? '先完成反重力授权拿 refresh token 后开放'
    : unlocked
      ? '已解锁，无需重复执行'
      : lockState === 'confirming'
        ? '扫码结果复核中，尚未计入成功次数'
        : '先跑 agprobe 判定；发现验证门/未解锁时自动走 Cloud Shell+QR，结束后自动复核请求';
  const btns = [
    `<button class="btn mini" data-act="agauth" data-id="${esc(acc.id)}" title="在本号已登录窗口里走官方 OAuth 同意流，自动拿 refresh token">授权</button>`,
    `<button class="btn mini ${req.ok === true ? 'ok' : req.ok === false ? 'danger' : ''}" data-act="agprobe" data-id="${esc(acc.id)}"${
      !hasRt ? ' disabled' : ''
    } title="${esc(!hasRt ? '先完成反重力授权拿 refresh token 后开放' : '反重力探测：RT刷新 → loadCodeAssist → generateContent 最小请求，落盘连通/解锁状态（429 配额耗尽也算通）')}">探测</button>`,
    `<button class="btn mini ${(acc.agy?.quota?.ok) === true ? 'ok' : (acc.agy?.quota?.ok) === false ? 'danger' : ''}" data-act="agyquota" data-id="${esc(acc.id)}"${
      !hasRt ? ' disabled' : ''
    } title="${esc(!hasRt ? '先完成反重力授权拿 refresh token 后开放' : '反重力额度：分组 5h/周窗口 + 按模型细分')}">额度</button>`,
    `<button class="btn mini ${unlocked ? 'ok' : pending || blocked || req.ok === false ? 'danger' : ''}" data-act="gcpunlock" data-id="${esc(acc.id)}"${
      !hasRt || unlocked ? ' disabled' : ''
    } title="${esc(unlockTitle)}">解锁GCP</button>`
  ].join('');
  const rtPaste = `<div class="kv"><span class="k">RT</span><input class="agy-rt-input" placeholder="粘贴 refresh_token（有 RT 可跳过授权）" autocomplete="off"><button class="btn mini" data-agy-rt="${esc(acc.id)}">存</button></div>`;
  const reqMeta = [
    req.error || req.detail || '',
    req.status ? `HTTP ${req.status}` : '',
    Number.isFinite(req.ms) ? `${(req.ms / 1000).toFixed(1)}s` : '',
    req.checkedAt ? fmtTime(req.checkedAt) : ''
  ].filter(Boolean).join(' · ');
  const requestLine = req.checkedAt
    ? `<div class="state-line"><span class="chip chip-inspect ${req.ok ? 'ok' : 'bad'}">${req.ok ? '请求成功' : '请求失败'}</span>` +
      `<span class="desc" style="color:var(--dim);font-size:11px">${esc(reqMeta)}</span></div>`
    : '';
  const unlockLine = hasRt
    ? `<div class="state-line"><span class="chip chip-inspect ${lockCls}">${lockLabel}</span>` +
      `<span class="desc" style="color:var(--dim);font-size:11px">${esc(lockDetail)}${un.checkedAt || sh.checkedAt ? ` · ${fmtTime(un.checkedAt || sh.checkedAt)}` : ''}</span></div>`
    : '';
  /* 额度明细：分组 5h/周窗口条 + 按模型最低额（agyquota 落盘 agy.quota） */
  const quota = agy.quota || {};
  const quotaLines = [];
  if (quota.checkedAt) {
    quotaLines.push(
      `<div class="state-line"><span class="chip chip-inspect ${quota.ok ? 'ok' : 'bad'}">${quota.ok ? '额度' : '额度查询失败'}</span>` +
      `<span class="desc" style="color:var(--dim);font-size:11px">${esc(quota.detail || '')} · ${fmtTime(quota.checkedAt)}</span></div>`
    );
    /* 模型×窗口 卡片网格：大字 pct + 进度条 + 重置倒计时（参照 IDE 额度面板样式） */
    const shortName = (n) => (/gemini/i.test(n) ? 'Gemini' : /claude|gpt/i.test(n) ? 'Claude+GPT' : (String(n || '').split(/\s+/)[0] || '额度'));
    const winLabel = (w, fallback) => (/week/i.test(w) ? '周' : /day|24/i.test(w) ? '日' : w || fallback || '?');
    const cards = [];
    for (const g of quota.groups || []) {
      for (const bk of g.buckets || []) {
        if (bk.remainingPct == null) continue;
        const p = bk.remainingPct;
        const cls2 = p >= 50 ? 'ok' : p >= 25 ? 'warn' : 'bad';
        const reset = bk.resetInMs != null ? `${fmtLeft(bk.resetInMs)} 后重置` : (bk.resetTime ? `${fmtTime(Date.parse(bk.resetTime) || bk.resetTime)} 重置` : '');
        cards.push(
          `<div class="quota-card ${cls2}">` +
          `<div class="quota-head"><span class="quota-name">${esc(shortName(g.name))} · ${esc(winLabel(bk.window, bk.id))}</span><span class="quota-pct">${p}%</span></div>` +
          `<div class="quota-bar"><i style="width:${Math.max(0, Math.min(100, p))}%"></i></div>` +
          `<div class="quota-reset">${esc(reset || ' ')}</div>` +
          `</div>`
        );
      }
    }
    if (cards.length) quotaLines.push(`<div class="quota-grid">${cards.join('')}</div>`);
  }
  const body =
    `<div class="state-line"><span class="chip chip-inspect ${cls}">${label}</span>` +
    `<span class="desc" style="color:var(--dim);font-size:11px">${esc(meta || (hasRt ? '已授权' : ''))}</span>` +
    `<span class="drawer-actions">${btns}</span></div>` +
    (agy.detail ? `<div class="desc" style="color:var(--dim);font-size:11px">${esc(agy.detail)}</div>` : '') +
    requestLine +
    unlockLine +
    quotaLines.join('') +
    rtPaste;
  return `<div class="drawer-sec"><div class="drawer-sec-title">反重力/GCP</div>${body}</div>`;
}

function copyBtn(key, tip = '复制') {
  return `<button class="btn mini copy" data-copy-key="${key}" title="${tip}">复制</button>`;
}

function kvRow(k, v, opts = {}) {
  if (!v && !opts.keep) return '';
  const inner = opts.raw ? v : esc(v || '—');
  return `<div class="kv"><span class="k">${esc(k)}</span><span class="v ${opts.mono ? 'mono' : ''}">${inner}</span>${opts.copy ? copyBtn(opts.copy) : ''}</div>`;
}

/** 家庭组/付款/订阅 三个侦察分区（仅母号渲染；未侦察给提示） */
function drawerInspect(acc) {
  if (roleOf(acc) !== 'master') return '';
  const ins = acc.inspect || {};
  const secs = [];

  // —— 家庭组 ——
  const f = ins.family;
  let familyHtml;
  if (!f) {
    familyHtml = '<div class="empty-hint">未侦察——母号登录成功后自动拉取</div>';
  } else {
    const stateMap = {
      manager: ['ok', '管理员'], no_family: ['warn', '无家庭组'], member_of_other: ['warn', '他人家庭成员'],
      not_logged_in: ['bad', '登录失效'], error: ['bad', '侦察失败'], unknown: ['dim', '未知']
    };
    const [cls, label] = stateMap[f.state] || stateMap.unknown;
    const cap = f.memberCount != null ? `成员 ${f.memberCount}/5${f.full ? '（已满员）' : ''}` : '';
    // Google One 家庭共享态（details 页「being shared」/stopgoogleonesharing 判据）
    const shareMap = { on: ['ok', '共享已开'], off: ['warn', '共享未开'], unknown: ['dim', '共享?'] };
    const shareChip = f.sharing
      ? `<span class="chip chip-inspect ${shareMap[f.sharing]?.[0] || 'dim'}">${shareMap[f.sharing]?.[1] || '共享?'}</span>`
      : '';
    // 成员行：直接按 memberRefs 逐行渲染（每条自带唯一 href/email/名字）。
    // 旧版用 f.members 名字回查 refs——占位名「Member」重复时每行都命中第一个 ref，
    // 全员错配成同一邮箱（2026-12-14 dwedssd4 实证）。
    // 邮箱匹配到系统子号 → 显示「已纳管」，否则给「补充」按钮（粘贴凭据即纳管）
    const refs = f.memberRefs || [];
    const managed = new Set((state.accounts || []).filter((a) => a.role === 'child').map((a) => String(a.email || '').toLowerCase()));
    const memberRows = refs.length ? refs : (f.members || []).map((n) => ({ name: n, email: '', href: '' }));
    const members = memberRows.length
      ? `<div class="member-list">${memberRows
          .map((r) => {
            const mEmail = (r.email || '').toLowerCase();
            const isManaged = mEmail && managed.has(mEmail);
            const emailLine = mEmail ? `<div style="font-size:10px;color:var(--dim)">${esc(mEmail)}</div>` : '';
            const actionBtn = isManaged
              ? '<span class="role-tag" style="color:var(--ok)">已纳管</span>'
              : `<button class="btn mini" data-supp-name="${esc(r.name || '')}" data-supp-email="${esc(mEmail)}" title="补充该成员的账号凭据，纳管为本母号的子号">补充</button>`;
            return `<div class="m"><span>${esc(r.name || '成员')}${emailLine}</span><span style="display:flex;align-items:center;gap:6px"><span class="role-tag">成员</span>${actionBtn}<button class="btn mini danger" data-kick-name="${esc(r.name || '')}" data-kick-href="${esc(r.href || '')}" title="从家庭组移除该成员（需过重验证门，全自动）">踢出</button></span></div>`;
          })
          .join('')}</div>`
      : '';
    /* 待处理邀请与系统子号对账（2026-12-14 用户裁决）：受邀邮箱规范化后命中子号
       → 「接受邀请」直按（familyaccept，子号池窗内自动走完加入流程）；
       未纳管仅展示——没凭据自动化无从谈起。数据由 familysync 产出（渲染态权威）。 */
    const invs = Array.isArray(f.invitations) ? f.invitations : [];
    const childByEmail = new Map(
      (state.accounts || []).filter((a) => a.role === 'child').map((a) => [normEmail(a.email), a])
    );
    const invHtml = invs.length
      ? `<div class="member-list"><div class="kick-head">待处理邀请（${invs.length}）</div>${invs
          .map((inv) => {
            const iEmail = String(inv.email || '').toLowerCase();
            const child = childByEmail.get(normEmail(inv.email));
            const acceptBtn = child
              ? `<button class="btn mini" data-act="familyaccept" data-id="${esc(child.id)}" title="子号在池容器内自动接受邀请并加入家庭组（不重发邀请）">接受邀请</button>`
              : '<span class="role-tag dim">未纳管</span>';
            const cancelBtn = iEmail
              ? `<button class="btn mini danger" data-cancel-inv="${esc(iEmail)}" title="母号协议撤回该待处理邀请（fijTGe，免重验证）">取消</button>`
              : '';
            const emailLine = iEmail ? `<div style="font-size:10px;color:var(--dim)">${esc(iEmail)}</div>` : '';
            return `<div class="m"><span>${esc(inv.name || iEmail || `邀请 #${inv.id || '?'}`)}${emailLine}</span><span style="display:flex;align-items:center;gap:6px"><span class="role-tag" style="color:var(--warn)">待处理</span>${acceptBtn}${cancelBtn}</span></div>`;
          })
          .join('')}</div>`
      : '';
    /* 踢出台账：移除不可逆——谁被踢了/什么时候/走协议还是 UI 必须可回溯 */
    const kicks = Array.isArray(acc.familyKicks) ? acc.familyKicks : [];
    const kicksHtml = kicks.length
      ? `<div class="kick-list"><div class="kick-head">踢出历史（${kicks.length}）</div>${kicks
          .slice(0, 20)
          .map(
            (k) =>
              `<div class="m kick-row"><span>${esc(k.email || k.name || k.memberId || '?')}${
                k.name && k.email && k.name !== k.email ? `<span style="color:var(--dim);font-size:10px"> · ${esc(k.name)}</span>` : ''
              }</span><span class="role-tag" title="${k.method === 'protocol' ? '协议注入移除' : 'UI 流程移除'}">${esc(
                fmtTime(k.at)
              )}${k.method === 'protocol' ? ' · 协议' : ''}</span></div>`
          )
          .join('')}</div>`
      : '';
    const invChip = invs.length ? `<span class="chip chip-inspect warn" title="已发出但尚未接受的邀请">待邀 ${invs.length}</span>` : '';
    familyHtml = `<div class="state-line"><span class="chip chip-inspect ${cls}">${label}</span>${shareChip}<span style="font-size:12px">${esc(cap)}</span>${invChip}</div>
      <div class="desc" style="color:var(--dim);font-size:11px">${esc(f.detail || '')}</div>${members}${invHtml}${kicksHtml}`;
  }
  secs.push(`<div class="drawer-sec"><div class="drawer-sec-title">家庭组<span style="display:flex;gap:8px;align-items:center">${f?.checkedAt ? `<span class="state-note">${esc(fmtTime(f.checkedAt))} 侦察</span>` : ''}<button class="btn mini" data-act="familysync" data-id="${esc(acc.id)}" title="只刷新家庭组成员名单与待处理邀请（渲染态 DOM 复核），不跑登录侦察其余项">同步成员</button><button class="btn mini" data-act="familysetup" data-id="${esc(acc.id)}" title="开启家庭组（无家庭则创建，本人为管理员）+ 开启 Google One 家庭共享（存储/AI 套餐共享给成员）">开启</button><button class="btn mini" data-pull-child="${esc(acc.id)}" title="从子号列表勾选拉入本母号家庭：未归属自动关联 + 母号发邀请 + 子号自动接受">拉子号</button></span></div>${familyHtml}</div>`);

  // Child roster comes from the master detail, never from the filtered account table.
  secs.push('<section id="drawer-container" class="drawer-sec" aria-label="子号容器"></section>');

  // —— 付款资料 ——
  const pm = ins.payments;
  let pmHtml;
  if (!pm) {
    pmHtml = '<div class="empty-hint">未侦察</div>';
  } else {
    const pmMap = {
      open: ['warn', '开启中'], closed_or_none: ['ok', '已关闭/未开通'],
      not_logged_in: ['bad', '登录失效'], error: ['bad', '侦察失败'], unknown: ['dim', '未知']
    };
    const [cls, label] = pmMap[pm.state] || pmMap.unknown;
    pmHtml = `<div class="state-line"><span class="chip chip-inspect ${cls}">${label}</span></div>
      <div class="desc" style="color:var(--dim);font-size:11px">${esc(pm.detail || '')}</div>`;
  }
  secs.push(`<div class="drawer-sec"><div class="drawer-sec-title">付款资料</div>${pmHtml}</div>`);

  // —— 订阅（Ultra/AI Pro 等，过期时间是补费决策依据） ——
  const sub = ins.subscription;
  let subHtml;
  if (!sub) {
    subHtml = '<div class="empty-hint">未侦察</div>';
  } else {
    const subMap = {
      active: ['ok', '订阅中'], none: ['dim', '无订阅'],
      not_logged_in: ['bad', '登录失效'], error: ['bad', '侦察失败'], unknown: ['dim', '未知']
    };
    const [cls, label] = subMap[sub.state] || subMap.unknown;
    const items = (sub.items || [])
      .map(
        (it) =>
          `<div class="m"><span>${esc(it.name || it)}${it.note ? `<span style="color:var(--dim);font-size:10px"> · ${esc(it.note)}</span>` : ''}</span><span class="role-tag" style="color:var(--warn)">${esc(it.renew || '')}</span></div>`
      )
      .join('');
    subHtml = `<div class="state-line"><span class="chip chip-inspect ${cls}">${label}</span></div>
      <div class="desc" style="color:var(--dim);font-size:11px">${esc(sub.detail || '')}</div>
      ${items ? `<div class="member-list">${items}</div>` : ''}`;
  }
  secs.push(`<div class="drawer-sec"><div class="drawer-sec-title">订阅</div>${subHtml}</div>`);

  return secs.join('');
}

function drawerAccountInfo(acc) {
  const rows = [
    kvRow('密码', acc.password ? '••••••••' : '', { copy: acc.password ? 'password' : '', keep: true }),
    kvRow('恢复邮箱', acc.recovery || '', { copy: acc.recovery ? 'recovery' : '', mono: true }),
    kvRow('2FA 密钥', acc.totp ? '••••••••' : '', { copy: acc.totp ? 'totp' : '' }),
    kvRow('备注', acc.label || ''),
    kvRow('角色', { master: '母号', child: '子号', standalone: '独立号' }[roleOf(acc)] || '—'),
    acc.parentEmail ? kvRow('所属母号', acc.parentEmail, { mono: true }) : '',
    roleOf(acc) === 'child' ? kvRow('池容器', acc.poolContainerName
      ? `${acc.poolContainerName}（会话在池容器执行）`
      : '未入池（走母号容器）') : '',
    kvRow('时区', acc.timezone || ''),
    kvRow('指纹语言', acc.locale || ''),
    /* 导入人（2026-12-14）：谁导入的号——系统自动建档的显示「系统」 */
    state.caps?.usersRead ? kvRow('导入人', importerText(acc) + (acc.importedAt ? ` · ${fmtTime(acc.importedAt)}` : '')) : ''
  ].filter(Boolean).join('');
  return `<div class="drawer-sec"><div class="drawer-sec-title">账号信息</div>${rows}</div>`;
}

function drawerProxy(acc) {
  const info = acc.proxyInfo || {};
  let stateHtml = '';
  if (acc.proxy && acc.proxyInfo) {
    const cls = info.ok ? 'ok' : 'bad';
    const label = info.ok ? '连通' : '不通';
    const extra = info.ok
      ? [info.exitIp || '', info.country || '', info.ms != null ? `${info.ms}ms` : ''].filter(Boolean).join(' · ')
      : (info.error || '失败');
    stateHtml = `<div class="state-line"><span class="chip chip-inspect ${cls}">${label}</span><span class="desc" style="color:var(--dim);font-size:11px">${esc(extra)}</span></div>`;
  } else if (acc.proxy) {
    stateHtml = '<div class="empty-hint">未体检</div>';
  }
  const body = acc.proxy
    ? kvRow('地址', acc.proxyMasked || '', { mono: true, copy: 'proxy', keep: true }) + stateHtml
    : '<div class="empty-hint">未绑定代理（直连）</div>';
  return `<div class="drawer-sec"><div class="drawer-sec-title">代理</div>${body}</div>`;
}

function drawerFingerprint(acc) {
  const fp = acc.fingerprint || {};
  const rows = [
    kvRow('平台', fp.platform || ''),
    kvRow('屏幕', fp.screen || ''),
    kvRow('硬件', fp.cores != null ? `${fp.cores} 核 / ${fp.memory || '—'}` : ''),
    kvRow('GPU', fp.gpu || ''),
    kvRow('时区', acc.timezone || fp.timezone || ''),
    kvRow('语言', acc.locale || fp.locale || '')
  ].filter(Boolean).join('');
  if (!rows) return '';
  return `<div class="drawer-sec"><div class="drawer-sec-title">指纹</div>${rows}</div>`;
}

function drawerHistory(acc) {
  const st = acc.stats || {};
  const hist = (acc.history || [])
    .map((h) => {
      const dot = ['session_unconfirmed','qr_unverified'].includes(h.state) ? '<span class="dim" title="待核对">●</span>' :
        h.ok === false ? '<span class="bad-dot">●</span>' : '<span class="ok-dot">●</span>';
      return `<div class="h"><span class="t">${esc(fmtTime(h.ts))}</span>${dot}<span>${esc(h.action || '')}${h.detail ? ' · ' + esc(String(h.detail).slice(0, 60)) : ''}</span></div>`;
    })
    .join('');
  return `<div class="drawer-sec"><div class="drawer-sec-title">统计与历史</div>
    ${kvRow('登录', `成功 ${st.loginOk || 0} / 失败 ${st.loginFail || 0}`)}
    <div class="drawer-history">${hist || '<div class="empty-hint">暂无历史</div>'}</div>
  </div>`;
}

/** 人机检测分区（仅容器子号）：死号判据的可视化 + 复检入口 */
function drawerScreen(acc) {
  if (roleOf(acc) !== 'child' || !acc.parentId) return '';
  const scr = acc.screen || {};
  const isDead = scr.state === 'dead' || acc.status === 'dead';
  const stateMap = { ok: ['ok', '已复核'], dead: ['bad', scr.reason === 'manual' ? '手动死号' : '死号'], unknown: ['dim', '无结论'] };
  const [cls, label] = isDead ? ['bad', scr.reason === 'manual' ? '手动死号' : '死号'] : stateMap[scr.state] || ['dim', '未检过'];
  const meta = [
    scr.checkedAt ? `检于 ${fmtTime(scr.checkedAt)}` : '',
    scr.reason ? `原因 ${scr.reason === 'manual' ? '人工标记' : scr.reason}` : ''
  ].filter(Boolean).join(' · ');
  const toggleBtn = isDead
    ? `<button class="btn mini" data-unmark-dead="${esc(acc.id)}" title="解除死号标记">解除死号</button>`
    : `<button class="btn mini danger" data-mark-dead="${esc(acc.id)}" title="手动标记该子号为死号">标死号</button>`;
  const body =
    `<div class="state-line"><span class="chip chip-inspect ${cls}">${label}</span>` +
    `<span class="desc" style="color:var(--dim);font-size:11px">${esc(meta)}</span>` +
    `<span class="drawer-actions"><button class="btn mini ${isDead ? 'danger' : ''}" data-act="precheck" data-id="${esc(acc.id)}" title="容器窗真实登录流复核：撞人机判死，跑通则给死号翻案">复核</button>${toggleBtn}</span></div>` +
    (scr.detail ? `<div class="desc" style="color:var(--dim);font-size:11px">${esc(scr.detail)}</div>` : '') +
    (isDead ? '<div class="desc" style="color:var(--err);font-size:11px">死号凭据动作已全部禁用。可点「解除死号」恢复，或点「复核」重走登录检测。</div>' : '');
  return `<div class="drawer-sec"><div class="drawer-sec-title">人机检测</div>${body}</div>`;
}

function renderDrawer(acc) {
  $('#drawer-email').textContent = acc.email;
  const roleNames = { master: '母号', child: '子号', standalone: '独立号' };
  $('#drawer-badges').innerHTML = [
    `<span class="chip chip-inspect dim">${roleNames[roleOf(acc)] || '账号'}</span>`,
    subscriptionBadge(acc),
    acc.live ? '<span class="badge live">运行中</span>' : '',
    statusChip(acc)
  ].filter(Boolean).join('');

  $('#drawer-body').innerHTML = [
    drawerActions(acc),
    drawerScreen(acc),
    drawerInspect(acc),
    drawerAgy(acc),
    drawerAccountInfo(acc),
    drawerProxy(acc),
    drawerFingerprint(acc),
    drawerHistory(acc)
  ].filter(Boolean).join('');
  redrawContainer();
}


async function inviteSelectedChildren(masterId, children) {
  const list = (children || []).filter((c) => c && c.id && c.email);
  if (!list.length) {
    toast('请先勾选要邀请并加入的子号（不会自动作用于容器内全部子号）', 'warn');
    return;
  }
  const childIds = list.map((c) => c.id);
  const invitees = list.map((c) => String(c.email).trim().toLowerCase());
  try {
    const r = await api(`/api/accounts/${masterId}/family`, {
      method: 'POST',
      body: { params: { childIds, invitees, explicitInvitees: true } }
    });
    appendLog({ ts: Date.now(), level: 'info', msg: `已提交 邀请并加入（${list.length} 个所选子号）→ ${r.job?.id || ''}` });
    toast(`已提交「邀请并加入」：${list.length} 个子号（母号邀请后将自动加入）`, 'ok');
    scheduleRefresh(200);
  } catch (e) {
    appendLog({ ts: Date.now(), level: 'error', msg: `邀请并加入提交失败: ${e.message}` });
    toast(`邀请并加入失败：${e.message}`, 'error');
  }
}

/** 单独接受邀请：跳过母号发邀请环节，逐个子号直接跑 familyaccept——
 *  母号侧已有待处理邀请时用（重发会烧邀请额度；服务端去重码 6 虽不重复但也没必要）。 */
async function acceptSelectedChildren(children) {
  const list = (children || []).filter((c) => c && c.id && c.email);
  if (!list.length) {
    toast('请先勾选要接受邀请的子号（不会自动作用于容器内全部子号）', 'warn');
    return;
  }
  let ok = 0;
  let fail = 0;
  for (const c of list) {
    try {
      const r = await api(`/api/accounts/${c.id}/familyaccept`, { method: 'POST', body: { params: {} } });
      ok += 1;
      appendLog({ ts: Date.now(), level: 'info', msg: `已提交 接受邀请 [${c.email}] → ${r.job?.id || ''}` });
    } catch (e) {
      fail += 1;
      appendLog({ ts: Date.now(), level: 'error', msg: `接受邀请提交失败 [${c.email}]: ${e.message}` });
    }
  }
  toast(`已提交「接受邀请」：${ok}/${list.length} 个子号${fail ? `（${fail} 个提交失败）` : ''}`, ok ? 'ok' : 'error');
  scheduleRefresh(200);
}

async function removeSelectedChildren(children) {
  const list = (children || []).filter((c) => c && c.id && c.email);
  if (!list.length) {
    toast('请先勾选要移除的子号（不会自动作用于全部子号）', 'warn');
    return;
  }
  const preview = list.slice(0, 6).map((c) => c.email).join('\n');
  const more = list.length > 6 ? `\n…等共 ${list.length} 个子号` : '';
  const stillJoined = list.filter((c) => String(c.inviteState || '').toLowerCase() === 'joined').length;
  const joinedWarn = stillJoined
    ? `\n\n⚠ 注意：其中 ${stillJoined} 个子号当前仍标为「已进家庭」——「移除子号」仅将其从本系统子号列表删除，不会自动从 Google 家庭组踢出（如需退组请先点「踢出家庭」）。`
    : '';
  const ok =
    typeof confirm === 'function'
      ? confirm(
          `确定将以下 ${list.length} 个子号从子号列表中移除吗？\n\n${preview}${more}\n\n移除后将从系统删除，且后续同步 Roxy 容器窗口时不会自动拉回。${joinedWarn}`
        )
      : true;
  if (!ok) return;
  try {
    const ids = list.map((c) => c.id);
    const r = await api('/api/accounts/remove-children', { method: 'POST', body: { ids } });
    const idSet = new Set(ids);
    for (const id of ids) {
      state.selected.delete(id);
      drawerState.picker.selected.delete(id);
    }
    if (drawerState.id && idSet.has(drawerState.id)) closeDrawer();
    appendLog({ ts: Date.now(), level: 'info', msg: `已从子号列表移除 ${r.removed ?? ids.length} 个子号` });
    toast(`已移除 ${r.removed ?? ids.length} 个子号`, 'ok');
    await loadAccounts();
    if (drawerState.id) await refreshDrawer();
  } catch (e) {
    appendLog({ ts: Date.now(), level: 'error', msg: `移除子号失败: ${e.message}` });
    toast(`移除子号失败：${e.message}`, 'error');
  }
}

async function kickSelectedChildren(masterId, children) {
  const list = (children || []).filter((c) => c && c.id && c.email);
  if (!list.length) {
    toast('请先勾选要踢出家庭的子号（不会自动作用于全部子号）', 'warn');
    return;
  }
  const preview = list.slice(0, 5).map((c) => c.email).join('\n');
  const more = list.length > 5 ? `\n…等共 ${list.length} 个子号` : '';
  const ok =
    typeof confirm === 'function'
      ? confirm(`确定将以下 ${list.length} 个子号踢出家庭组（或取消待处理邀请）吗？\n\n${preview}${more}\n\n移除后成员将失去家庭共享权益。`)
      : true;
  if (!ok) return;
  try {
    const r = await api(`/api/accounts/${masterId}/familyremove`, {
      method: 'POST',
      body: { params: { childIds: list.map((c) => c.id) } }
    });
    appendLog({ ts: Date.now(), level: 'info', msg: `已提交 踢出家庭（${list.length} 个子号）→ ${r.job?.id || ''}` });
    toast(`已提交「踢出家庭」：${list.length} 个子号`, 'ok');
    scheduleRefresh(200);
  } catch (e) {
    appendLog({ ts: Date.now(), level: 'error', msg: `踢出家庭提交失败: ${e.message}` });
    toast(`踢出家庭失败：${e.message}`, 'error');
  }
}

async function runAction(id, act) {
  try {
    if (act === 'familyremove') {
      const targetAcc = (state.accounts || []).find((a) => a.id === id) || (drawerState.id === id ? drawerState.acc : null);
      if (targetAcc && roleOf(targetAcc) === 'child' && targetAcc.parentId) {
        await kickSelectedChildren(targetAcc.parentId, [targetAcc]);
        return;
      }
    }
    if (act === 'family') {
      const targetAcc = (state.accounts || []).find((a) => a.id === id) || (drawerState.id === id ? drawerState.acc : null);
      if (targetAcc && roleOf(targetAcc) === 'child' && targetAcc.parentId) {
        await inviteSelectedChildren(targetAcc.parentId, [targetAcc]);
        return;
      }
      // 邀请并加入严格基于已勾选子号：优先抽屉「子号容器」勾选项，其次主表在当前母号子页的勾选项
      let picked = [];
      if (drawerState.id === id && drawerState.picker.parentId === id) {
        const pickedIds = new Set(drawerState.picker.ids());
        picked = (drawerState.acc?.containerChildren || []).filter((k) => pickedIds.has(k.id));
      }
      if (!picked.length) {
        const g = findGroup(id);
        if (g) picked = (g.children || []).filter((c) => state.selected.has(c.id));
      }
      await inviteSelectedChildren(id, picked);
      return;
    }
    if (act === 'familyaccept') {
      await runFamilyAccept(id);
      return;
    }
    if (act === 'proxy-check' || act === 'focus' || act === 'fingerprint') {
      const r = await api(`/api/accounts/${id}/${act}`, { method: 'POST', body: {} });
      if (act === 'proxy-check')
        appendLog({
          ts: Date.now(),
          level: r.ok ? 'ok' : 'warn',
          msg: `代理检测: ${r.info?.exitIp || ''} ${r.info?.error || ''}`
        });
      scheduleRefresh(150);
      return;
    }
    const r = await api(`/api/accounts/${id}/${act}`, { method: 'POST', body: { params: {} } });
    appendLog({ ts: Date.now(), level: 'info', msg: `已提交 ${act} → ${r.job?.id || ''}` });
    scheduleRefresh(200);
  } catch (e) {
    appendLog({ ts: Date.now(), level: 'error', msg: `${act} 失败: ${e.message}` });
    toast(`${act} 失败：${e.message}`, 'error');
  }
}

async function runBatch(action) {
  /* 邀请成员铁律：只邀请明确勾选的子号，绝不空选回落全表（防误邀容器内全部成员） */
  if (action === 'family') {
    const selectedAccs = (state.accounts || []).filter((a) => state.selected.has(a.id));
    const selectedChildren = selectedAccs.filter((a) => roleOf(a) === 'child' && a.parentId);
    if (!selectedChildren.length) {
      toast('请先勾选要邀请并加入的子号（不会自动作用于容器内全部子号）', 'warn');
      return;
    }
    try {
      const r = await api('/api/batch', { method: 'POST', body: { action: 'family', ids: selectedChildren.map((c) => c.id) } });
      appendLog({ ts: Date.now(), level: 'info', msg: `批量邀请并加入所选 ${selectedChildren.length} 个子号（入队 ${r.queued} 个母号任务）` });
      toast(`已提交「邀请并加入」：${selectedChildren.length} 个子号（母号邀请后将自动加入）`, 'ok');
      scheduleRefresh(200);
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `邀请并加入失败: ${e.message}` });
      toast(`邀请并加入失败：${e.message}`, 'error');
    }
    return;
  }
  if (action === 'removechild') {
    const selectedAccs = (state.accounts || []).filter((a) => state.selected.has(a.id));
    const selectedChildren = selectedAccs.filter((a) => roleOf(a) !== 'master');
    await removeSelectedChildren(selectedChildren);
    return;
  }
  if (action === 'familyremove') {
    const selectedAccs = (state.accounts || []).filter((a) => state.selected.has(a.id));
    const selectedChildren = selectedAccs.filter((a) => roleOf(a) === 'child' && a.parentId);
    if (!selectedChildren.length) {
      toast('请先勾选要踢出家庭的子号（不会自动作用于全部子号）', 'warn');
      return;
    }
    const preview = selectedChildren.slice(0, 5).map((c) => c.email).join('\n');
    const more = selectedChildren.length > 5 ? `\n…等共 ${selectedChildren.length} 个子号` : '';
    const ok =
      typeof confirm === 'function'
        ? confirm(`确定将以下 ${selectedChildren.length} 个子号踢出家庭组（或取消待处理邀请）吗？\n\n${preview}${more}\n\n移除后成员将失去家庭共享权益。`)
        : true;
    if (!ok) return;
    try {
      const r = await api('/api/batch', { method: 'POST', body: { action: 'familyremove', ids: selectedChildren.map((c) => c.id) } });
      appendLog({ ts: Date.now(), level: 'info', msg: `批量踢出家庭所选 ${selectedChildren.length} 个子号（入队 ${r.queued} 个母号任务）` });
      toast(`已提交「踢出家庭」：${selectedChildren.length} 个子号`, 'ok');
      scheduleRefresh(200);
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `批量踢出家庭失败: ${e.message}` });
      toast(`踢出家庭失败：${e.message}`, 'error');
    }
    return;
  }
  /* 作用域铁律：勾选用勾选；空选=当前可见行。绝不发空 ids 让服务端自作主张
     扩大到全部账号——钻取模型下那会穿过层级打到看不见的号（安全红线）。 */
  let ids = [...state.selected];
  if (!ids.length) ids = buildRows().filter((d) => d.acc).map((d) => d.acc.id);
  if (!ids.length) {
    toast('当前没有可作用的账号', 'warn');
    return;
  }
  const body = { action, ids };
  try {
    const r = await api('/api/batch', { method: 'POST', body });
    appendLog({ ts: Date.now(), level: 'info', msg: `批量 ${action} 入队 ${r.queued}` });
    toast(`批量 ${action} 入队 ${r.queued} 个`, 'ok');
    scheduleRefresh(200);
  } catch (e) {
    appendLog({ ts: Date.now(), level: 'error', msg: `批量 ${action} 失败: ${e.message}` });
    toast(`批量 ${action} 失败：${e.message}`, 'error');
  }
}

/* ------------------------------- 母子号：挂载 / 解除 ------------------------------- */
function findGroup(masterId) {
  return state.model.tree.find((g) => g.master.id === masterId) || null;
}

/* ==================== 指定 Roxy 浏览器窗口绑定子号容器 ==================== */
const roxyBindState = {
  masterId: '',
  masterEmail: '',
  windows: [],
  pickedDirId: '',
  pickedName: '',
  loading: false
};

function scoreRoxyWindowForMaster(w, masterEmail) {
  const name = String(w.windowName || '').toLowerCase();
  const em = String(masterEmail || '').trim().toLowerCase();
  const prefix = em.split('@')[0] || '';
  if (em && name.includes(em) && (name.includes('child') || name.includes('子号'))) return 100;
  if (prefix && prefix.length >= 4 && name.includes(prefix) && (name.includes('child') || name.includes('子号'))) return 90;
  if (em && name === em) return 40;
  if (prefix && prefix.length >= 4 && name.includes(prefix)) return 75;
  if (name.includes('子号') || name.includes('[children]')) return 50;
  return 0;
}

function renderRoxyBindList() {
  const box = $('#roxy-bind-list');
  const foot = $('#roxy-bind-picked');
  if (!box) return;
  if (roxyBindState.loading) {
    box.innerHTML = '<div class="empty-hint" style="padding:20px">正在读取 Roxy 浏览器窗口列表…</div>';
    return;
  }
  const q = String($('#roxy-bind-q')?.value || '').trim().toLowerCase();
  const filtered = roxyBindState.windows
    .filter((w) => {
      if (!q) return true;
      return (
        String(w.windowName || '').toLowerCase().includes(q) ||
        String(w.remark || '').toLowerCase().includes(q) ||
        String(w.sortNum ?? '').includes(q) ||
        String(w.dirId || '').toLowerCase().includes(q)
      );
    })
    .sort((a, b) => {
      const sa = scoreRoxyWindowForMaster(a, roxyBindState.masterEmail);
      const sb = scoreRoxyWindowForMaster(b, roxyBindState.masterEmail);
      if (sb !== sa) return sb - sa;
      return (Number(b.sortNum) || 0) - (Number(a.sortNum) || 0);
    });

  if (!filtered.length) {
    box.innerHTML = `<div class="empty-hint" style="padding:20px">${
      roxyBindState.windows.length ? '没有匹配该名称的 Roxy 窗口' : '未读取到任何 Roxy 窗口（请确认 Roxy 客户端已启动）'
    }</div>`;
  } else {
    box.innerHTML = filtered
      .map((w) => {
        const picked = roxyBindState.pickedDirId === w.dirId;
        const bound = w.boundTo;
        const boundTag = bound
          ? bound.id === roxyBindState.masterId && bound.kind === 'container'
            ? '<span class="chip chip-inspect ok">当前绑定</span>'
            : `<span class="chip chip-inspect dim" title="已关联 ${esc(bound.email)}">${bound.kind === 'container' ? '已绑容器' : '母号窗'}</span>`
          : '';
        const liveTag = w.openStatus ? '<span class="badge live">运行中</span>' : '';
        const proxyTag = w.hasProxy ? '<span class="chip chip-inspect dim">含代理</span>' : '';
        return `<div class="roxy-win-item ${picked ? 'is-picked' : ''}" data-roxy-dir="${esc(w.dirId)}" data-roxy-name="${esc(w.windowName)}">
          <div class="roxy-win-main">
            <input type="radio" name="roxy-win-pick" ${picked ? 'checked' : ''} />
            ${w.sortNum != null ? `<span class="roxy-win-sort">#${esc(w.sortNum)}</span>` : ''}
            <span class="roxy-win-name">${esc(w.windowName || '(未命名窗口)')}</span>
            ${w.remark ? `<span class="dim" style="font-size:11px">(${esc(truncate(w.remark, 24))})</span>` : ''}
          </div>
          <div class="roxy-win-tags">${liveTag}${proxyTag}${boundTag}</div>
        </div>`;
      })
      .join('');
  }

  if (foot) {
    if (roxyBindState.pickedDirId) {
      foot.textContent = `已选窗口：${roxyBindState.pickedName || roxyBindState.pickedDirId}`;
    } else if (q) {
      foot.textContent = `未点选行，点击绑定将按输入名称「${truncate(q, 24)}」自动匹配`;
    } else {
      foot.textContent = `共 ${roxyBindState.windows.length} 个 Roxy 窗口，请点选或输入窗口名称`;
    }
  }
}

async function fetchRoxyWindowsForModal() {
  roxyBindState.loading = true;
  renderRoxyBindList();
  try {
    const r = await api('/api/roxy/windows');
    roxyBindState.windows = Array.isArray(r.windows) ? r.windows : [];
    const master = (state.accounts || []).find((a) => a.id === roxyBindState.masterId);
    if (master?.childrenProfileId && !roxyBindState.pickedDirId) {
      const cur = roxyBindState.windows.find((w) => w.dirId === master.childrenProfileId);
      if (cur) {
        roxyBindState.pickedDirId = cur.dirId;
        roxyBindState.pickedName = cur.windowName;
      }
    }
  } catch (e) {
    roxyBindState.windows = [];
    toast(`读取 Roxy 窗口列表失败：${e.message}`, 'error');
  } finally {
    roxyBindState.loading = false;
    renderRoxyBindList();
  }
}

async function openRoxyBindModal(masterId) {
  const master = (state.accounts || []).find((a) => a.id === masterId) || (drawerState.id === masterId ? drawerState.acc : null);
  if (!master) return;
  roxyBindState.masterId = masterId;
  roxyBindState.masterEmail = master.email || '';
  roxyBindState.pickedDirId = master.childrenProfileId || '';
  roxyBindState.pickedName = master.childrenProfileName || '';
  if ($('#roxy-bind-hint')) {
    $('#roxy-bind-hint').textContent = `为母号 ${master.email} 指定 Roxy 子号容器窗口（已自动将名称含该母号/子号的窗口置顶）：`;
  }
  if ($('#roxy-bind-q')) $('#roxy-bind-q').value = '';
  const modal = $('#modal-roxy-bind');
  if (modal) modal.hidden = false;
  await fetchRoxyWindowsForModal();
  $('#roxy-bind-q')?.focus();
}

async function submitRoxyBind(syncNow = true) {
  const masterId = roxyBindState.masterId;
  if (!masterId) return;
  const q = String($('#roxy-bind-q')?.value || '').trim();
  const body = roxyBindState.pickedDirId
    ? { dirId: roxyBindState.pickedDirId, windowName: roxyBindState.pickedName, syncNow }
    : { windowName: q, syncNow };
  if (!body.dirId && !body.windowName) {
    toast('请点选一个 Roxy 窗口，或输入窗口名称', 'warn');
    return;
  }
  try {
    const r = await api(`/api/accounts/${masterId}/bind-container`, { method: 'POST', body });
    const modal = $('#modal-roxy-bind');
    if (modal) modal.hidden = true;
    const msg = syncNow
      ? `已绑定窗口「${r.windowName || r.dirId}」，正在启动同步容器内已登录账号…`
      : `已绑定 Roxy 窗口「${r.windowName || r.dirId}」`;
    appendLog({ ts: Date.now(), level: 'ok', msg });
    toast(msg, 'ok', 4000);
    await loadAccounts();
    if (drawerState.id === masterId) await refreshDrawer();
  } catch (e) {
    toast(`绑定失败：${e.message}`, 'error');
  }
}

async function unbindRoxyContainer(masterId) {
  if (!masterId) return;
  try {
    await api(`/api/accounts/${masterId}/bind-container`, { method: 'POST', body: { clear: true } });
    toast('已解除 Roxy 容器窗口绑定（Roxy 原窗口未关闭/未删除）', 'info');
    await loadAccounts();
    if (drawerState.id === masterId) await refreshDrawer();
  } catch (e) {
    toast(`解绑失败：${e.message}`, 'error');
  }
}

/* ------------------------------- 导入：三段式 ------------------------------- */
function importDefaults() {
  const d = {};
  const proxy = $('#import-proxy')?.value.trim() || '';
  if (proxy) d.proxy = proxy;
  const role = $('#import-role')?.value || '';
  if (role) d.role = role;
  if (role === 'child') {
    const parentEmail = $('#import-parent')?.value || '';
    if (parentEmail) d.parentEmail = parentEmail;
  }
  return d;
}

/** 「导入为角色=子号」时必须有归属母号可选可选；返回 '' 表示校验通过，否则是错误文案 */
function validateImportRole() {
  /* 不关联子号合法（2026-12-07 用户裁决）：母子分线后关联走「划分母号」批量 UI，
     导入不再要求归属母号。行内结构（[母号]/缩进/母号=）仍会解析出归属——那是用户显式表达，照收。 */
  return '';
}

/** 母号下拉从当前树模型现取（同导出弹窗）；一个都没有时禁用预览/确认并提示 */
function fillImportParents() {
  const sel = $('#import-parent');
  if (!sel) return;
  sel.innerHTML = '';
  for (const g of state.model?.tree || []) {
    const opt = document.createElement('option');
    opt.value = g.master.email;
    const used = g.slots?.used ?? g.children?.length ?? '?';
    opt.textContent = `${g.master.email}（${used} 子号）`;
    sel.appendChild(opt);
  }
}

function syncImportRoleUI() {
  const role = $('#import-role')?.value || '';
  $('#import-parent-row').hidden = role !== 'child';
  if (role === 'child') fillImportParents();
}

/* 子号导入专属动作档（2026-12-14 用户裁决）：链路组合选项只在子号线开闸——
   disabled 兜住不敬 hidden 的浏览器；已选中值失效时回退「不执行」。 */
function syncImportActionCtx() {
  const isChild = state.importCtx === 'child';
  $$('#import-action .imp-act-child').forEach((o) => {
    o.hidden = !isChild;
    o.disabled = !isChild;
  });
  const sel = $('#import-action');
  if (sel?.selectedOptions?.[0]?.disabled) sel.value = '';
}

function resetImportSteps({ keepText = true } = {}) {
  state.preview = null;
  state.importDegraded = false;
  if (!keepText) $('#import-text').value = '';
  $('#import-preview').textContent = '';
  $('#imp-step2').hidden = true;
  $('#imp-degrade').hidden = true;
  $('#imp-degrade').textContent = '';
  $('#imp-counts').innerHTML = '';
  $('#imp-groups').innerHTML = '';
  $('#imp-lists').innerHTML = '';
  const confirm = $('#imp-confirm');
  confirm.disabled = true;
  $('#imp-confirm-hint').textContent = '先点「预览」查看新增/更新/冲突，再确认导入';
}

function isNewItem(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.isNew === true || item.is_new === true || item.new === true) return true;
  if (item.isNew === false || item.is_new === false || item.new === false) return false;
  if (item.action === 'added') return true;
  if (item.action === 'updated' || item.action === 'skipped') return false;
  return null;
}

function previewNode(item, depth = 0) {
  const email = typeof item === 'string' ? item : item?.email || item?.account || item?.value || '(未识别)';
  const fresh = isNewItem(item);
  const mark =
    fresh === null
      ? ''
      : `<span class="imp-mark ${fresh ? 'imp-mark-new' : 'imp-mark-exist'}">${fresh ? '新' : '已存在'}</span>`;
  const line = typeof item === 'object' && item ? (item.line ?? item.lineNo ?? null) : null;
  const meta = line != null ? `<span class="imp-meta">第 ${esc(line)} 行</span>` : '';
  return `<div class="imp-node${depth ? ' imp-child' : ''}">${depth ? '<span class="tree-branch">└</span>' : ''}${mark}<span class="imp-email">${esc(
    email
  )}</span>${meta}</div>`;
}

function previewGroups(groups) {
  if (!Array.isArray(groups) || !groups.length) return '<div class="imp-empty">没有可预览的分组</div>';
  return groups
    .map((g) => {
      const master = g.master || g.parent || (g.email ? { email: g.email, isNew: g.isNew } : null);
      const children = g.children || g.items || g.childs || [];
      const standalone = g.standalone || [];
      const rows = [];
      if (master) rows.push(previewNode(master, 0));
      children.forEach((c) => rows.push(previewNode(c, 1)));
      standalone.forEach((s) => rows.push(previewNode(s, 0)));
      return `<div class="imp-group">${rows.join('') || '<div class="imp-empty">空分组</div>'}</div>`;
    })
    .join('');
}

function issueList(title, arr, cls) {
  if (!Array.isArray(arr) || !arr.length) return '';
  const items = arr
    .map((it) => {
      const line = it?.line ?? it?.lineNo ?? it?.row ?? it?.index ?? '?';
      const reason =
        it?.reason ||
        it?.message ||
        it?.error ||
        it?.detail ||
        (typeof it === 'string' ? it : JSON.stringify(it));
      const raw = it?.text || it?.raw || it?.source || it?.original || it?.value || '';
      return `<li><span class="imp-line">第 ${esc(line)} 行</span><span class="imp-reason">${esc(
        truncate(reason, 120)
      )}</span>${raw ? `<span class="imp-raw">${esc(truncate(raw, 60))}</span>` : ''}</li>`;
    })
    .join('');
  return `<details class="imp-issues imp-${cls}" ${cls === 'bad' ? 'open' : ''}>
    <summary>${title}（${arr.length}）</summary><ul>${items}</ul></details>`;
}

function renderPreview(r) {
  const conflicts = Array.isArray(r.conflicts) ? r.conflicts : [];
  const errors = Array.isArray(r.errors) ? r.errors : [];
  const warnings = Array.isArray(r.warnings) ? r.warnings : [];
  const counts = [
    ['新增', pickNum(r.added, 0), 'ok'],
    ['更新', pickNum(r.updated, 0), 'info'],
    ['跳过', pickNum(r.skipped, 0), 'muted'],
    ['冲突', pickNum(r.conflictCount, conflicts.length), conflicts.length ? 'bad' : 'muted']
  ];
  $('#imp-counts').innerHTML = counts
    .map(([k, v, cls]) => `<div class="imp-count ${cls}">${k}<b>${v}</b></div>`)
    .join('');
  $('#imp-groups').innerHTML = previewGroups(r.groups);
  $('#imp-lists').innerHTML =
    issueList('冲突', conflicts, 'bad') +
    issueList('错误', errors, 'bad') +
    issueList('警告', warnings, 'warn');
}

async function doPreview({ silent = false } = {}) {
  const text = $('#import-text').value;
  if (!text.trim()) {
    if (!silent) toast('先粘贴账号文本', 'warn');
    return;
  }
  const roleErr = validateImportRole();
  if (roleErr) {
    if (!silent) toast(roleErr, 'warn', 5200);
    return;
  }
  const btn = $('#btn-preview');
  btn.disabled = true;
  btn.textContent = '预览中…';
  $('#import-preview').textContent = '正在请求预览…';
  try {
    const r = await api('/api/accounts/import', {
      method: 'POST',
      body: { text, defaults: importDefaults(), dryRun: true, mastersOnly: state.importCtx === 'outer' }
    });
    state.preview = r;
    const hasGroups = Array.isArray(r.groups);
    state.importDegraded = !hasGroups;
    const degrade = $('#imp-degrade');
    if (hasGroups) {
      degrade.hidden = true;
      degrade.textContent = '';
    } else {
      degrade.hidden = false;
      degrade.textContent = `服务端未支持预览，已按直连导入处理${
        pickNum(r.added, 0) + pickNum(r.updated, 0) ? '（本次预览请求已被服务端当作真实导入执行）' : ''
      }`;
    }
    renderPreview(r);
    $('#imp-step2').hidden = false;
    $('#import-preview').textContent = `新增 ${pickNum(r.added, 0)} · 更新 ${pickNum(r.updated, 0)} · 跳过 ${pickNum(
      r.skipped,
      0
    )}`;
    const confirm = $('#imp-confirm');
    confirm.disabled = false;
    $('#imp-confirm-hint').textContent = hasGroups
      ? '确认后写入数据库，并刷新列表'
      : '服务端未支持预览，已按直连导入处理，确认后将再次直连导入';
  } catch (e) {
    /* 预览接口整体失败 → 降级为直连导入 */
    state.preview = null;
    state.importDegraded = true;
    const degrade = $('#imp-degrade');
    degrade.hidden = false;
    degrade.textContent = `预览接口不可用（${e.message}）；服务端未支持预览，已按直连导入处理`;
    $('#imp-counts').innerHTML = '';
    $('#imp-groups').innerHTML = '<div class="imp-empty">无预览数据，可直接导入</div>';
    $('#imp-lists').innerHTML = '';
    $('#imp-step2').hidden = false;
    $('#import-preview').textContent = `预览失败: ${e.message}`;
    const confirm = $('#imp-confirm');
    confirm.disabled = false;
    $('#imp-confirm-hint').textContent = '服务端未支持预览，已按直连导入处理，确认后直接导入';
  } finally {
    btn.disabled = false;
    btn.textContent = '预览';
  }
}

async function doImport() {
  const text = $('#import-text').value;
  if (!text.trim()) {
    toast('先粘贴账号文本', 'warn');
    return;
  }
  const roleErr = validateImportRole();
  if (roleErr) {
    toast(roleErr, 'warn', 5200);
    return;
  }
  const confirm = $('#imp-confirm');
  confirm.disabled = true;
  confirm.textContent = '导入中…';
  try {
    const r = await api('/api/accounts/import', {
      method: 'POST',
      body: { text, defaults: importDefaults(), dryRun: false, mastersOnly: state.importCtx === 'outer', childStorage: $('#import-storage')?.value || 'pool' }
    });
    const conflicts = Array.isArray(r.conflicts) ? r.conflicts.length : 0;
    const added = pickNum(r.added, 0);
    const updated = pickNum(r.updated, 0);
    const skipped = pickNum(r.skipped, 0);
    let summary = `导入完成：新增 ${added} · 更新 ${updated} · 跳过 ${skipped}${conflicts ? ` · 冲突 ${conflicts}` : ''}`;
    const pa = r.proxyAssign;
    if (pa && (pa.assigned || pa.exhausted?.length)) {
      summary += ` · 代理分配 ${pa.assigned ?? 0}${pa.exhausted?.length ? `，⚠ ${pa.exhausted.length} 个号无可用代理——请去代理池补充` : ''}`;
    }
    if (r.autoImportJobs) summary += ` · 流水线自动入队 ${r.autoImportJobs} 个（登录→授权→解锁GCP）`;
    $('#import-preview').textContent = summary;
    appendLog({ ts: Date.now(), level: 'ok', msg: summary });
    await loadAccounts();
    toast(summary, 'ok', 5200);

    const action = $('#import-action')?.value || '';
    if (action) {
      const ids = (r.items || []).filter((i) => i && i.action !== 'skipped' && i.id).map((i) => i.id);
      if (ids.length) {
        /* 子号链路组合（2026-12-14 批次分阶段裁决）：chainSteps 让整批按阶段推进——
           全批登录落定→齐推授权→全批落定→齐推解锁，不再是单号连跑多棒 */
        const chains = {
          login_agauth: ['login', 'agauth'],
          login_agauth_gcp: ['login', 'agauth', 'gcpunlock']
        };
        const steps = chains[action];
        const invitees = ($('#cfg-invitees')?.value || '').split(/[,;\s]+/).filter(Boolean);
        const body = steps
          ? { action: steps[0], ids, params: { chainSteps: steps.slice(1) } }
          : { action, ids, invitees };
        await api('/api/batch', { method: 'POST', body });
        appendLog({ ts: Date.now(), level: 'info', msg: `导入后动作 ${action} 入队 ${ids.length} 个` });
      }
    }
    $('#modal-import').hidden = true;
    resetImportSteps({ keepText: false });
    scheduleRefresh(300);
  } catch (e) {
    $('#import-preview').textContent = `导入失败: ${e.message}`;
    appendLog({ ts: Date.now(), level: 'error', msg: `导入失败: ${e.message}` });
    toast(`导入失败：${e.message}`, 'error');
  } finally {
    confirm.textContent = '确认导入';
    confirm.disabled = state.preview ? false : true;
  }
}

/** 导入人下拉：列出所有登录账号 + 「系统自动建档」。
 *  只有能读账号列表的角色才有这一列（channel 角色看不到别人的号）。 */
function fillImportedFilter() {
  const sel = $('#imported-filter');
  if (!sel || !state.caps?.usersRead) return;
  const users = (state.userCache?.users || []).slice();
  users.sort((a, b) => String(a.email || '').localeCompare(String(b.email || '')));
  sel.innerHTML =
    '<option value="">全部导入人</option>' +
    users.map((u) => `<option value="${esc(u.id)}">${esc(u.email || u.id)}</option>`).join('') +
    '<option value="none">系统自动建档</option>';
  sel.value = state.importedFilter || '';
}

/* ------------------------------- 事件绑定 ------------------------------- */
function bind() {
  $('#btn-refresh').onclick = () => loadAccounts();

  /* ---------------- 右侧导航：页面切换 ---------------- */
  /* 页面切换的唯一入口（导航按钮与「渠道行跳账号页」共用）——两侧都走这里才能保证
     页头/批量栏的显隐（applyKindChrome）、选择清空、数据加载行为一致。 */
  function showPage(target, { kind = '' } = {}) {
    $$('.nav-btn').forEach((x) => {
      const same = x.dataset.page === target && (!kind || x.dataset.kind === kind);
      x.classList.toggle('active', same);
    });
    $$('.page').forEach((pg) => (pg.hidden = pg.id !== `page-${target}`));
    if (target === 'proxies') loadPool();
    if (target === 'channels') loadChannelPage();
    if (target === 'users') loadUsers();
    if (target === 'settings' || target === 'automation') loadConfig();
    if (target === 'accounts') {
      /* 两页拆分：母号/子号共用表格机械，按 data-kind 切角色过滤。
         跨页必清空选择——批量作用域铁律的保险丝（可见行定义随页变） */
      const k = kind === 'children' ? 'children' : kind === 'masters' ? 'masters' : state.kind;
      if (k !== state.kind) {
        state.kind = k;
        state.selected.clear();
        state.masterView = null;
      }
      applyKindChrome();
      scheduleRefresh(100);
    }
  }
  state.showPage = showPage;

  $$('.nav-btn').forEach((b) => {
    b.onclick = () => showPage(b.dataset.page, { kind: b.dataset.kind || '' });
  });

  /* 页头/批量栏按 kind 变形：标题、导入按钮文案、划分母号按钮显隐 */
  function applyKindChrome() {
    const isChildren = state.kind === 'children';
    const h2 = document.querySelector('#page-accounts .page-head h2');
    if (h2) h2.textContent = isChildren ? '子号管理' : '母号管理';
    const imp = $('#btn-import');
    if (imp) imp.textContent = isChildren ? '导入子号' : '导入母号';
    const assignBtn = $('#btn-assign-master');
    if (assignBtn) assignBtn.hidden = !isChildren;
    const poolBtn = $('#btn-pool');
    if (poolBtn) poolBtn.hidden = !isChildren;
    /* 母号页隐藏子号专用批量（邀请并加入/踢出家庭/移除子号），子号页反之显示 */
    $$('[data-ctx="child"]').forEach((el) => { el.hidden = !isChildren; });
  }

  /* 池容器分配/出池（抽屉按钮，事件委托） */
  document.addEventListener('click', async (ev) => {
    const assignBtn = ev.target.closest('[data-pool-assign]');
    const unassignBtn = ev.target.closest('[data-pool-unassign]');
    if (!assignBtn && !unassignBtn) return;
    const id = (assignBtn || unassignBtn).dataset.poolAssign || (assignBtn || unassignBtn).dataset.poolUnassign;
    const isAssign = Boolean(assignBtn);
    try {
      (assignBtn || unassignBtn).disabled = true;
      const r = await api(isAssign ? '/api/pool/assign' : '/api/pool/unassign', { method: 'POST', body: { ids: [id] } });
      if (isAssign) {
        const one = (r.results || [])[0] || {};
        toast(one.ok ? `已入池 ${one.poolName || ''}` : `入池失败：${one.detail || '未知'}`, one.ok ? 'ok' : 'error', 4000);
      } else {
        toast('已出池（回落旧模型）', 'ok');
      }
      await loadAccounts();
      if (drawerState.id) await refreshDrawer();
    } catch (e) {
      toast(`池操作失败：${e.message}`, 'error');
      (assignBtn || unassignBtn).disabled = false;
    }
  });

  /* 池容器集群总览弹窗 */
  async function loadPoolModal() {
    const box = $('#pool-list');
    if (!box) return;
    box.innerHTML = '<p class="hint">加载中…</p>';
    try {
      const r = await api('/api/pool');
      const cs = r.containers || [];
      if (!cs.length) {
        box.innerHTML = '<p class="hint">还没有池容器——导入子号（存储位置选池容器）或用抽屉「入池」按钮创建。</p>';
        return;
      }
      box.innerHTML = cs.map((c) => {
        const pct = Math.round((c.occupancy / c.capacity) * 100);
        const barCls = c.occupancy >= c.capacity ? 'danger' : pct >= 80 ? 'warn' : '';
        const members = (c.members || []).map((m) =>
          `<span class="pill" style="margin:2px 4px 2px 0;display:inline-block;${m.dead ? 'opacity:.45;text-decoration:line-through' : ''}"${m.dead ? ' title="跳人机/死号——不占容量槽位"' : ''}>${esc(m.email)}</span>`).join('');
        const deadPart = c.deadCount ? ` <span class="hint" title="跳人机/死号不占会话槽位">+${c.deadCount}死</span>` : '';
        return `<div class="kv" style="margin-bottom:14px;border:1px solid var(--line,#333);border-radius:8px;padding:10px">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
            <b>${esc(c.name)}</b>
            <span class="hint">${esc(c.proxyMasked || '直连')}</span>
            <span class="${barCls ? 'text-' + barCls : ''}" title="有效占用/容量（死号不计入）"><b>${c.occupancy}</b>/${c.capacity}${deadPart}</span>
          </div>
          <div style="background:var(--bg2,#222);border-radius:4px;height:6px;margin-bottom:8px">
            <div style="width:${pct}%;height:100%;border-radius:4px;background:${barCls === 'danger' ? '#e5534b' : barCls === 'warn' ? '#d29922' : '#3fb950'}"></div>
          </div>
          <div>${members || '<span class="hint">空容器</span>'}</div>
        </div>`;
      }).join('');
    } catch (e) {
      box.innerHTML = `<p class="hint">加载失败：${esc(e.message)}</p>`;
    }
  }
  $('#btn-pool')?.addEventListener('click', () => { const m = $('#modal-pool'); if (m) m.hidden = false; loadPoolModal(); });
  $('#btn-pool-reload')?.addEventListener('click', loadPoolModal);

  /* 划分母号（2026-12-07 两页拆分）：勾选子号 → 选择母号 → batch-edit parentEmail 批量关联 */
  $('#btn-assign-master')?.addEventListener('click', () => {
    const ids = [...state.selected];
    if (!ids.length) { toast('先勾选要划分的子号', 'error'); return; }
    const childIds = ids.filter((id) => {
      const a = (state.accounts || []).find((x) => x.id === id);
      return a && a.role !== 'master';
    });
    if (!childIds.length) { toast('勾选的没有子号（母号不能被划分）', 'error'); return; }
    const masters = (state.accounts || []).filter((a) => a.role === 'master');
    if (!masters.length) { toast('系统里还没有母号', 'error'); return; }
    $('#assign-count').textContent = String(childIds.length);
    $('#assign-master').innerHTML =
      '<option value="">（解除关联——不再属于任何母号）</option>' +
      masters.map((m) => `<option value="${esc(m.email)}">${esc(m.email)}</option>`).join('');
    $('#modal-assign').hidden = false;
    $('#btn-assign-go').onclick = async () => {
      const parentEmail = $('#assign-master').value;
      $('#btn-assign-go').disabled = true;
      try {
        /* 划分方向带 role=child（独立号升格）；解除方向只清 parentEmail 不动角色——
           服务端校验 roleIn==='child' 时无母号会报错，解除方向绝不能带 role */
        const set = parentEmail ? { role: 'child', parentEmail } : { parentEmail: '' };
        const r = await api('/api/accounts/batch-edit', {
          method: 'POST',
          body: { ids: childIds, set }
        });
        toast(`划分完成：${r.updated ?? childIds.length} 个子号 → ${parentEmail || '（已解除关联）'}`, 'ok');
        $('#modal-assign').hidden = true;
        state.selected.clear();
        await loadAccounts();
      } catch (e) {
        toast(`划分失败：${e.message}`, 'error');
      } finally {
        $('#btn-assign-go').disabled = false;
      }
    };
  });

  /* 拉子号入家庭（2026-12-11 用户裁决）：母号视角从子号列表勾选，不再走 txt 导入——
     未归属的先 batch-edit 关联本母号，然后整批提交 family（邀请→自动接受加入）。 */
  const pullState = { masterId: '', sel: new Set() };
  function pullCandidates(masterId) {
    const accs = (state.accounts || []).filter((a) => a.role !== 'master');
    return accs
      .map((a) => {
        const dead = a.screen?.state === 'dead' || a.status === 'dead';
        const inv = String(a.inviteState || '').toLowerCase();
        const parentEmail = a.parentId ? (state.accounts || []).find((x) => x.id === a.parentId)?.email || '?' : '';
        let why = '';
        let note = '';
        if (dead) why = '死号';
        /* conflict=实证「已在别家组里」（familyaccept 归属复核打的标）——无论归属先滤掉 */
        else if (inv === 'conflict') why = '已在其他家庭';
        else if (a.parentId && a.parentId !== masterId) {
          /* 跨母号：joined/sent/pending 禁用（已在他家组内或有在途邀请，改绑会错家庭）；
             其余（none/failed/rejected/conflict 等）可选——提交端会顺带改绑本母号 */
          if (inv === 'joined') why = `已加入 ${parentEmail} 的家庭`;
          else if (inv === 'sent' || inv === 'pending') why = `已归属 ${parentEmail}（有在途邀请）`;
          else note = `归属 ${parentEmail}·选中改绑`;
        }
        else if (a.parentId === masterId && inv === 'joined') why = '已加入';
        /* GCP 解锁闸（2026-12-14 用户裁决）：没过 gcp 解锁的子号不入家庭——
           未测/未解锁/复核中/不可解锁一律过滤，与列表「已解锁」徽章同源判据。 */
        if (!why && !agyUnlockSummary(a).unlocked) {
          why = '未过GCP解锁';
          note = '';
        }
        return { acc: a, parentEmail, eligible: !why, why, note };
      })
      .sort((x, y) => Number(y.eligible) - Number(x.eligible) || x.acc.email.localeCompare(y.acc.email));
  }
  function renderPullList() {
    const q = ($('#pull-q').value || '').trim().toLowerCase();
    const list = pullCandidates(pullState.masterId).filter((x) => !q || x.acc.email.toLowerCase().includes(q));
    const box = $('#pull-list');
    box.innerHTML = '';
    if (!list.length) {
      box.innerHTML = '<p class="hint">没有可拉的子号（全部已加入、归属其它母号或未过GCP解锁）</p>';
    }
    for (const x of list) {
      const a = x.acc;
      const inv = String(a.inviteState || '').toLowerCase();
      const [icls, ilabel] = INVITE_MAP[inv] || ['muted', inv || '未邀请'];
      const row = document.createElement('label');
      row.style.cssText = `display:flex;align-items:center;gap:10px;padding:8px 12px;background:#161b22;border:1px solid #21262d;border-radius:8px;cursor:${x.eligible ? 'pointer' : 'not-allowed'};opacity:${x.eligible ? 1 : 0.45}`;
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = pullState.sel.has(a.id);
      cb.disabled = !x.eligible;
      cb.onchange = () => {
        if (cb.checked) pullState.sel.add(a.id); else pullState.sel.delete(a.id);
        $('#pull-sel').textContent = `已选 ${pullState.sel.size} 个`;
      };
      row.appendChild(cb);
      const em = document.createElement('span');
      em.style.cssText = 'color:#e6edf3;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
      em.textContent = a.email;
      row.appendChild(em);
      const right = document.createElement('span');
      right.style.cssText = 'margin-left:auto;display:flex;gap:6px;align-items:center;font-size:11px;color:#8b949e;white-space:nowrap';
      right.textContent = x.why || x.note || (a.parentId === pullState.masterId ? '本母号子号' : '未归属');
      if (!x.why) {
        const chip = document.createElement('span');
        chip.className = `tree-inv tree-inv-${icls}`;
        chip.textContent = ilabel;
        right.prepend(chip);
      }
      row.appendChild(right);
      box.appendChild(row);
    }
    $('#pull-sel').textContent = `已选 ${pullState.sel.size} 个`;
  }
  window.openPullChild = function (masterId) {
    const m = (state.accounts || []).find((a) => a.id === masterId);
    if (!m) return toast('母号不存在', 'error');
    pullState.masterId = masterId;
    pullState.sel = new Set(
      pullCandidates(masterId).filter((x) => x.eligible && x.acc.parentId === masterId && x.acc.inviteState !== 'joined').map((x) => x.acc.id)
    );
    $('#pull-master-email').textContent = m.email;
    $('#pull-q').value = '';
    renderPullList();
    $('#modal-pullchild').hidden = false;
  };
  $('#pull-q').addEventListener('input', renderPullList);
  $('#btn-pull-go').onclick = async () => {
    const m = (state.accounts || []).find((a) => a.id === pullState.masterId);
    const ids = [...pullState.sel];
    if (!ids.length) return toast('先勾选要拉的子号', 'error');
    const btn = $('#btn-pull-go');
    btn.disabled = true;
    try {
      const needAssign = ids.filter((id) => {
        const a = (state.accounts || []).find((x) => x.id === id);
        return a && a.parentId !== pullState.masterId;
      });
      if (needAssign.length) {
        await api('/api/accounts/batch-edit', {
          method: 'POST',
          body: { ids: needAssign, set: { role: 'child', parentEmail: m.email } }
        });
      }
      const r = await api('/api/batch', { method: 'POST', body: { action: 'family', ids } });
      toast(`已提交 ${ids.length} 个子号：${needAssign.length ? `关联 ${needAssign.length} 个 + ` : ''}邀请并加入流程已排队`, 'ok', 6000);
      $('#modal-pullchild').hidden = true;
      await loadAccounts();
      scheduleRefresh(300);
    } catch (e) {
      toast(`拉子号失败：${e.message}`, 'error');
    } finally {
      btn.disabled = false;
    }
  };

  /* 初始页铬状态（默认 masters 页——隐藏子号专用批量按钮） */
  applyKindChrome();

  bindSupplement();
  $('#btn-import').onclick = () => {
    /* 钻取母号子页：页头按钮=「拉子号」——从子号列表勾选入家庭（12-11 用户裁决，
       顺带修正原 bug：钻取态该钮文案是导入子号但实际开的是母号导入） */
    if (state.masterView) {
      openPullChild(state.masterView);
      return;
    }
    /* 两页拆分（2026-12-07）：母号页导入=纯母号线，子号页导入=纯子号线（入池自动）。
       母子关联不再经导入结构——划分走子号页「划分母号」批量 UI */
    if (state.kind === 'children') {
      resetImportSteps({ keepText: true });
      state.importCtx = 'child';
      syncImportActionCtx();
      const roleSel = $('#import-role');
      roleSel.value = 'child';
      roleSel.disabled = true;
      roleSel.closest('label').hidden = true;
      $('#import-parent-row').hidden = true;
      $('#import-parent').disabled = true;
      $('#import-parent').value = '';
      const note = $('#imp-ctx-note');
      if (note) {
        note.hidden = false;
        note.textContent = '导入为子号：入库后自动分配池容器（10/窗超容自动新开）；关联母号用「划分母号」批量操作';
      }
      $('#modal-import').hidden = false;
      return;
    }
    resetImportSteps({ keepText: true });
    /* 外层导入：层级铁律——子号必须从母号子页进，这里不提供「全部作为子号」。
       文本里写了结构（[母号]/缩进）的照旧，结构优先级高于选择器。 */
    state.importCtx = 'outer';
    syncImportActionCtx();
    const roleSel = $('#import-role');
    roleSel.disabled = false;
    roleSel.value = 'master';
    /* 外层=只收母号：角色选择器整行隐藏（没有可选项），
       行内结构子号会被服务端 mastersOnly 跳过并在预览里点名 */
    roleSel.closest('label').hidden = true;
    $('#import-parent-row').hidden = true;
    $('#import-parent').disabled = false;
    const note = $('#imp-ctx-note');
    if (note) {
      note.textContent = '外层导入只收母号：文本里的子号行（缩进/段属结构）会被跳过并点名——子号请进母号子页导入';
      note.hidden = false;
    }
    $('#modal-import').hidden = false;
    $('#import-text').focus();
  };
  $('#import-role').onchange = syncImportRoleUI;
  /* 外部使用视图开关（2026-12-14）：切换列表↔外部档案区。
     进入时清钻取/勾选——外部号不参与批量，残留选择会污染「当前可见」语义 */
  $('#btn-external').onclick = () => {
    state.viewExternal = !state.viewExternal;
    $('#btn-external').classList.toggle('is-on', state.viewExternal);
    $('#btn-external').textContent = state.viewExternal ? '返回列表' : '外部';
    if (state.viewExternal) {
      state.masterView = null;
      state.selected.clear();
    }
    loadAccounts();
  };

  /* 文本格式导出 */
  let lastExportIds = []; // 最近一次 export-text 返回的账号 id——「导出并标记外部」的对象
  const loadExportText = async () => {
    /* 选中导出优先（2026-12-08 用户裁决）：列表有勾选就只导出勾选的——
       范围选择器整体失效隐藏；无勾选才回退 scope 语义 */
    const ids = [...state.selected];
    const scopeRow = $('#export-scope')?.closest('label');
    const hint = $('#export-sel-hint');
    if (ids.length) {
      if (scopeRow) scopeRow.hidden = true;
      $('#export-parent-row').hidden = true;
      if (hint) { hint.hidden = false; hint.textContent = `按列表勾选导出 ${ids.length} 个账号`; }
      try {
        const r = await api(`/api/export-text?ids=${ids.join(',')}`);
        $('#export-text').value = r.text || '';
        $('#export-count').textContent = r.count || 0;
        lastExportIds = Array.isArray(r.ids) ? r.ids : [];
      } catch (e) {
        toast(`导出失败：${e.message}`, 'error');
      }
      return;
    }
    if (scopeRow) scopeRow.hidden = false;
    if (hint) hint.hidden = true;
    const scope = $('#export-scope').value;
    const parent = $('#export-parent').value;
    $('#export-parent-row').hidden = scope !== 'by_parent';
    try {
      const r = await api(
        `/api/export-text?scope=${encodeURIComponent(scope)}${scope === 'by_parent' && parent ? `&parent=${encodeURIComponent(parent)}` : ''}`
      );
      $('#export-text').value = r.text || '';
      $('#export-count').textContent = r.count || 0;
      lastExportIds = Array.isArray(r.ids) ? r.ids : [];
    } catch (e) {
      toast(`导出失败：${e.message}`, 'error');
    }
  };
  $('#btn-export').onclick = () => {
    // 母号下拉从当前树形模型现取
    const sel = $('#export-parent');
    sel.innerHTML = '';
    for (const g of state.model?.tree || []) {
      const opt = document.createElement('option');
      opt.value = g.master.id;
      const used = g.slots?.used ?? g.children?.length ?? '?';
      opt.textContent = `${g.master.email}（${used} 子号）`;
      sel.appendChild(opt);
    }
    $('#modal-export').hidden = false;
    loadExportText();
  };
  $('#export-scope').onchange = loadExportText;
  $('#export-parent').onchange = loadExportText;
  $('#btn-export-copy').onclick = async () => {
    const text = $('#export-text').value;
    if (!text) {
      toast('没有可复制的导出内容', 'warn');
      return;
    }
    if (await copyText(text)) {
      toast(`已复制 ${$('#export-count').textContent} 个账号到剪贴板`, 'ok');
    } else {
      $('#export-text').select();
      toast('复制失败，已帮你全选，请手动 Ctrl+C', 'warn');
    }
  };
  /* 导出并标记外部（2026-12-14 用户裁决）：交付号从系统视野抽走——
     不进列表不参与批量/拉子号/自动化；「外部」视图可查可拉回。 */
  $('#btn-export-external').onclick = async () => {
    const text = $('#export-text').value;
    if (!text || !lastExportIds.length) {
      toast('没有可导出的账号', 'warn');
      return;
    }
    if (
      !confirm(
        `把这次导出的 ${lastExportIds.length} 个账号标记为「外部使用」？\n\n· 从账号列表抽走（点「外部」专门查看）\n· 不再参与批量/母号拉子号/自动分配/巡检等任何系统交互\n· 窗口/会话/代理/池归属原样保留，随时可拉回`
      )
    ) {
      return;
    }
    const btn = $('#btn-export-external');
    btn.disabled = true;
    try {
      /* 复制先于标记请求：execCommand 兜底在裸 HTTP 下也能工作；失败如实说，别谎报已复制 */
      const copied = await copyText(text).catch(() => false);
      const r = await api('/api/accounts/external', {
        method: 'POST',
        body: { ids: lastExportIds, on: true, by: 'export' }
      });
      if (copied) {
        toast(`已复制导出文本，并标记 ${r.marked} 个账号为外部使用`, 'ok');
        $('#modal-export').hidden = true;
      } else {
        $('#export-text').select();
        toast(`已标记 ${r.marked} 个账号为外部使用；剪贴板复制失败——已帮你全选，请 Ctrl+C`, 'warn', 6000);
      }
      await loadAccounts();
    } catch (e) {
      toast(`标记失败：${e.message}`, 'error');
    }
    btn.disabled = false;
  };
  /* ---------------- 代理池 ---------------- */
  const poolSel = new Set();

  const pxStatusText = { ok: '正常', fail: '失效', unchecked: '未检测' };

  function poolRowHtml(px) {
    const checked = poolSel.has(px.id) ? 'checked' : '';
    const rowCls = poolSel.has(px.id) ? ' class="px-checked"' : '';
    const st = px.status || 'unchecked';
    const geo = px.info && px.info.exitIp
      ? `<div class="px-geo">${esc(px.info.exitIp)}${px.info.country ? ' · ' + esc(px.info.country) : ''}${px.info.ms ? ` · ${px.info.ms}ms` : ''}</div>`
      : `<div class="px-geo dim">${st === 'fail' && px.info?.error ? esc(px.info.error).slice(0, 60) : '—'}</div>`;
    const names = (px.assignedEmails && px.assignedEmails.length ? px.assignedEmails : (px.assignedEmail ? [px.assignedEmail] : []));
    const assignee = names.length
      ? `<span class="px-assignee" title="${esc(names.join('\n'))}">${esc(names[0])}${names.length > 1 ? ` <b>+${names.length - 1}</b>` : ''}</span>`
      : '<span class="px-assignee free">空闲</span>';
    const unassignBtn = px.assignedTo ? `<button class="btn mini" data-px-unassign="${px.id}">解绑</button>` : '';
    return `<tr data-pid="${px.id}"${rowCls}>
      <td class="check"><input type="checkbox" data-px-check="${px.id}" ${checked} /></td>
      <td><div class="px-row-url" title="${esc(px.url)}">${esc(px.masked)}</div></td>
      <td><span class="px-status ${st}">${pxStatusText[st] || st}</span></td>
      <td>${geo}</td>
      <td>${assignee}</td>
      <td>
        <div class="actions">
          <button class="btn mini" data-px-check-one="${px.id}">体检</button>
          ${unassignBtn}
          <button class="btn mini danger ghost" data-px-del="${px.id}">删除</button>
        </div>
      </td>
    </tr>`;
  }

  function syncPoolSel() {
    const el = $('#pool-sel');
    if (!el) return;
    el.textContent = poolSel.size ? `已选 ${poolSel.size} 条` : '未选择';
    el.classList.toggle('active', poolSel.size > 0);
  }

  function renderPool(data) {
    const s = $('#pool-stats');
    s.innerHTML = [
      `<span class="ps"><b>${data.total}</b>总数</span>`,
      `<span class="ps"><b style="color:var(--ok)">${data.free}</b>空闲</span>`,
      `<span class="ps"><b>${data.assigned}</b>已分配</span>`,
      `<span class="ps"><b style="color:${data.bad ? 'var(--err)' : 'inherit'}">${data.bad}</b>失效</span>`
    ].join('');
    if (data.total === 0 && $('#pool-import-box')) $('#pool-import-box').open = true;
    const tb = $('#pool-rows');
    tb.innerHTML = data.items.length
      ? data.items.map(poolRowHtml).join('')
      : '<tr><td colspan="6" class="dim" style="text-align:center;padding:24px">池子是空的，展开上方「批量导入代理」开始</td></tr>';
    syncPoolSel();
  }

  async function loadPool() {
    try {
      const r = await api('/api/proxies');
      renderPool(r);
    } catch (e) {
      toast(`代理池加载失败：${e.message}`, 'error');
    }
  }

  /* ---------------- 渠道管理（2026-12-14 改制） ----------------
   * 渠道 = role=channel 的系统账号（不再是独立 key）。渠道用本人账号登录 /qrs 扫码。
   * 本页只读展示：email / 账号 ID / 名下账号数 / 扫码数 / 创建时间。
   * 创建渠道账号在「账号」页完成（与系统账号同一份数据）。 */
  let channelCache = { overview: {}, channels: [] };
  const channelQ = $('#channel-q');

  function channelLink(id) {
    /* cid 视图：管理员点渠道 ID 打开的是该渠道本人的扫码台（?cid=<渠道账号id>） */
    return `${location.origin}/qrs?cid=${encodeURIComponent(id || '')}`;
  }

  function renderChannels() {
    const st = $('#channel-stats');
    const o = channelCache.overview || {};
    if (st) {
      st.innerHTML = [
        `<span class="ps"><b>${o.channels || 0}</b>渠道总数</span>`,
        `<span class="ps"><b style="color:var(--ok)">${o.today || 0}</b>今日扫码</span>`,
        `<span class="ps"><b>${o.total || 0}</b>累计扫码</span>`,
        `<span class="ps"><b>${o.activeToday || 0}</b>今日活跃渠道</span>`,
        `<span class="ps"><b>${o.accounts || 0}</b>已归属账号</span>`,
        `<span class="ps"><b>${o.unbound || 0}</b>公共池账号</span>`
      ].join('');
    }
    const q = (channelQ?.value || '').trim().toLowerCase();
    const list = (channelCache.channels || []).filter(
      (c) => !q || String(c.email || '').toLowerCase().includes(q) || String(c.id || '').toLowerCase().includes(q)
    );
    const tb = $('#channel-rows');
    if (!tb) return;
    tb.innerHTML = list.length
      ? list.map(channelRowHtml).join('')
      : '<tr><td colspan="5" class="dim" style="text-align:center;padding:24px">还没有渠道账号——去「账号」页创建角色=渠道的账号</td></tr>';
  }

  function channelRowHtml(c) {
    /* 点渠道 ID = 打开「该渠道本人登录后看到的扫码台」（/qrs?cid=<id>，2026-12-14 用户裁决）。
       管理员看到的数据与该渠道本人登录完全一致；「看全部渠道 →」可回到全量。 */
    const link = channelLink(c.id);
    return `<tr data-cuid="${esc(c.id)}">
      <td><span class="channel-note">${esc(c.email || '')}</span></td>
      <td><div class="channel-id">
        <a class="channel-key" href="${esc(link)}" target="_blank" title="打开该渠道的扫码台（管理员代看，与该渠道本人登录所见一致）">${esc(c.id)}</a>
        <button class="btn mini channel-copy-btn channel-copy-icon" data-ckey-copy="${esc(c.id)}" title="复制渠道账号 ID" aria-label="复制渠道账号 ID">⧉</button>
      </div></td>
      <td><span class="channel-accts" title="归属到本渠道的 Google 账号数">${Number(c.accounts || 0)}</span></td>
      <td><span class="channel-accts" title="复核通过的扫码数">${Number(c.total || 0)}</span></td>
      <td><span class="dim" style="font-size:12px">${esc(fmtWhen(c.createdAt))}</span></td>
    </tr>`;
  }

  async function loadChannels() {
    try {
      const r = await api('/api/channels');
      channelCache = r;
      renderChannels();
    } catch (e) {
      toast(`渠道加载失败：${e.message}`, 'error');
    }
  }

  /* ---------------- 扫码日报（按日 / UTC+8，2026-12-14） ----------------
   * 日界由服务端按 UTC+8 计算（src/util/day.js），前端不做任何时区换算——
   * <input type="date"> 给的就是 'YYYY-MM-DD'，原样当参数传。
   * 「今天/近N天」快捷按钮也**必须以服务端返回的 today 为基准**：用浏览器 new Date()
   * 算的话，操作员在北京之外（UTC/美西）时本地「今天」和账本日界差一天，
   * 快捷按钮会查到空区间。today 未知（尚未拉过一次）时才退回本地日期。
   * 渠道角色只会拿到自己那一行（服务端过滤），前端无需额外处理。 */
  let scanTodayKey = '';
  function dayShift(days) {
    /* 纯字符串日键算术，不碰 Date 本地时区：anchored on UTC+8 的 today */
    const base = scanTodayKey || new Date().toISOString().slice(0, 10);
    const [y, m, d] = base.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + days));
    return t.toISOString().slice(0, 10);
  }

  function renderScanDaily(r) {
    const sum = $('#scan-summary');
    if (sum) {
      const span = r.from === r.to ? r.from : `${r.from} ~ ${r.to}`;
      sum.textContent = `${span}（${r.tz || 'UTC+8'}）：${r.total || 0} 次扫码 · 覆盖 ${(r.channels || []).length} 个渠道 · 历史累计 ${r.grandTotal || 0}`;
    }
    const tb = $('#scan-rows');
    if (!tb) return;
    const days = r.days || [];
    /* 倒序展示（最近的在上面）——查询区间本身是升序数组 */
    const rows = [...days].reverse();
    tb.innerHTML = rows.length
      ? rows
          .map((d) => {
            const parts = (d.byChannel || []).map(
              (c) => `${esc(c.email || c.id)} <b style="color:var(--txt)">${c.count}</b>`
            );
            return `<tr>
              <td><span class="dim" style="font-family:var(--mono)">${esc(d.day)}</span></td>
              <td><span class="channel-accts">${Number(d.total || 0)}</span></td>
              <td><span class="dim" style="font-size:12px">${parts.length ? parts.join('<span style="opacity:.35"> · </span>') : '—'}</span></td>
            </tr>`;
          })
          .join('')
      : '<tr><td colspan="3" class="dim" style="text-align:center;padding:24px">该区间没有扫码记录</td></tr>';
  }

  async function loadScanDaily(from, to) {
    const qs = new URLSearchParams();
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    try {
      const r = await api(`/api/channels/scans?${qs.toString()}`);
      /* 服务端给的 today 是 UTC+8 日键——快捷按钮的基准（见上方 dayShift 注释） */
      if (r.today) scanTodayKey = r.today;
      if ($('#scan-from')) $('#scan-from').value = r.from || '';
      if ($('#scan-to')) $('#scan-to').value = r.to || '';
      renderScanDaily(r);
    } catch (e) {
      toast(`日报加载失败：${e.message}`, 'error');
    }
  }

  $('#btn-scan-query')?.addEventListener('click', () => {
    const from = $('#scan-from')?.value || '';
    const to = $('#scan-to')?.value || '';
    if (from && to && from > to) return toast('开始日期不能晚于结束日期', 'warn');
    loadScanDaily(from, to);
  });
  $('#btn-scan-today')?.addEventListener('click', () => loadScanDaily(dayShift(0), dayShift(0)));
  $('#btn-scan-7d')?.addEventListener('click', () => loadScanDaily(dayShift(-6), dayShift(0)));
  $('#btn-scan-30d')?.addEventListener('click', () => loadScanDaily(dayShift(-29), dayShift(0)));
  /* 进渠道页：渠道表 + 今天的日报一起拉。
     注意：nav 的 onclick 在 bind() 里先注册，触发时这里早已执行完（const 已初始化），
     但为了避免「定义在绑定之后」的阅读困惑，这里仍是函数声明式的最外层 const，
     且刷新按钮与导航共用同一入口。 */
  const loadChannelPage = () => {
    loadChannels();
    const f = $('#scan-from')?.value || '';
    const t = $('#scan-to')?.value || '';
    /* 首次进入（输入框还空）发空参数：服务端按 UTC+8 缺省成今天，并把 today 日键
       回填进来（scanTodayKey），快捷按钮此后才有正确基准。已选过范围则保留用户选择。 */
    loadScanDaily(f, t);
  };

  $('#btn-channel-refresh')?.addEventListener('click', loadChannelPage);
  channelQ?.addEventListener('input', () => renderChannels());

  document.addEventListener('click', async (ev) => {
    const idCopyBtn = ev.target.closest('[data-ckey-copy]');
    if (!idCopyBtn) return;
    const ok = await copyText(idCopyBtn.dataset.ckeyCopy);
    toast(ok ? '渠道账号 ID 已复制' : '复制失败，请手动选中', ok ? 'ok' : 'error');
  });

  /* ---------------- 系统账号管理（2026-12-14） ----------------
   * 账号统一由后台添加，不开放注册。角色：super 超管 / admin 管理员 / channel 渠道。
   * 本页可见性由服务端下发的 caps 决定（管理员看不到创建超管的选项、看不到改角色/删除按钮）；
   * 真正的权限判定在服务端，这里只管显隐。 */
  /* 用户列表缓存挂到 state（accountCell 在 bind 外也要读归属邮箱） */
  const userCache = (state.userCache ||= { users: [], roles: [], me: null });
  const userQ = $('#user-q');
  const userRoleFilter = $('#user-role-filter');

  function fmtWhen(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  const PW_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  /* 前端随机密码：与后端 makePassword 同字符集同长度（去掉 0/O/1/l/I 等易混字符）。
     只是「默认值」——管理员可随意改成自己的密码，服务端仍会校验 ≥8 位。 */
  function genPassword(len = 24) {
    const buf = new Uint8Array(len);
    (globalThis.crypto || {}).getRandomValues?.(buf);
    let out = '';
    for (let i = 0; i < len; i++) out += PW_CHARS[(buf[i] || Math.floor(Math.random() * 256)) % PW_CHARS.length];
    return out;
  }

  /* 密码不入列表（2026-12-14 用户裁决：取消管理员查看密码，库里只留哈希） */
  function renderUsers() {
    const me = state.userCache?.me || state.me || {};
    const caps = state.caps || {};
    const q = (userQ?.value || '').trim().toLowerCase();
    const roleF = userRoleFilter?.value || '';
    const users = (state.userCache?.users || []).filter((u) => {
      if (roleF && u.role !== roleF) return false;
      if (!q) return true;
      return String(u.email || '').toLowerCase().includes(q) || String(u.id || '').toLowerCase().includes(q);
    });
    const st = $('#user-stats');
    if (st) {
      const all = userCache.users || [];
      const n = (r) => all.filter((u) => u.role === r).length;
      st.innerHTML = [
        `<span class="ps"><b>${all.length}</b>账号总数</span>`,
        `<span class="ps"><b>${n('super')}</b>超级管理员</span>`,
        `<span class="ps"><b>${n('admin')}</b>管理员</span>`,
        `<span class="ps"><b>${n('channel')}</b>渠道</span>`
      ].join('');
    }
    const tb = $('#user-rows');
    if (!tb) return;
    if (!users.length) {
      tb.innerHTML = '<tr><td colspan="7" class="dim" style="text-align:center;padding:24px">没有符合条件的账号</td></tr>';
      return;
    }
    tb.innerHTML = users.map((u) => {
      const self = u.id === me.id;
      const canRole = caps.usersRoleChange && !self;
      const canDel = caps.usersDelete && !self;
      const acts = [
        `<button class="btn mini" data-user-pw="${esc(u.id)}">改密码</button>`,
        canRole ? `<button class="btn mini" data-user-role="${esc(u.id)}">改角色</button>` : '',
        canDel ? `<button class="btn mini danger" data-user-del="${esc(u.id)}">删除</button>` : ''
      ].filter(Boolean).join('');
      return `<tr data-uid="${esc(u.id)}">
        <td><div class="user-mail-cell"><span class="user-email">${esc(u.email)}</span>${self ? '<span class="user-self">（当前登录）</span>' : ''}</div></td>
        <td><span class="user-role ${esc(u.role)}">${esc(u.roleLabel || u.role)}</span></td>
        <td><span class="user-id"><code>${esc(u.id)}</code><button class="btn mini channel-copy-icon" data-user-copy="${esc(u.id)}" title="复制账号 ID" aria-label="复制账号 ID">⧉</button></span></td>
        <td>${u.role === 'channel' ? Number(u.accounts || 0) : '<span class="dim">—</span>'}</td>
        <td>${u.role === 'channel' ? Number(u.total || 0) : '<span class="dim">—</span>'}</td>
        <td><span class="user-time">${esc(fmtWhen(u.createdAt))}</span></td>
        <td><div class="actions">${acts}</div></td>
      </tr>`;
    }).join('');
  }

  async function loadUsers() {
    try {
      const r = await api('/api/users');
      state.userCache = { users: r.users || [], roles: r.roles || [], me: state.me };
      renderUsers();
    } catch (e) {
      toast(`账号加载失败：${e.message}`, 'error');
    }
  }

  /* 改密码的结果反馈：新密码只在这次响应里出现，放 toast 里给操作者一次（可截图/复制） */
  function notifyNewPassword(user, password) {
    if (!password) return toast('密码已更新', 'ok');
    toast(`密码已更新：${password}`, 'ok', 12000);
  }

  $('#btn-user-refresh')?.addEventListener('click', loadUsers);
  userQ?.addEventListener('input', renderUsers);
  userRoleFilter?.addEventListener('change', renderUsers);

  $('#btn-user-create')?.addEventListener('click', () => {
    const caps = state.caps || {};
    /* 角色下拉只留当前账号有权创建的角色 */
    const sel = $('#nu-role');
    if (sel) {
      $$('#nu-role option').forEach((o) => {
        const need = o.dataset.need;
        o.hidden = need ? !caps[need] : false;
      });
      if (sel.selectedOptions[0]?.hidden) sel.value = 'channel';
    }
    $('#nu-email').value = '';
    /* 每次打开都预填一枚新的随机密码——用户裁决：在创建页面生成，可直接改或复制 */
    const pwInput = $('#nu-password');
    if (pwInput) pwInput.value = genPassword();
    const m = $('#modal-user-create');
    if (m) m.hidden = false;
  });

  $('#nu-pw-regen')?.addEventListener('click', () => {
    const pwInput = $('#nu-password');
    if (pwInput) pwInput.value = genPassword();
  });
  $('#nu-pw-copy')?.addEventListener('click', async () => {
    const pw = ($('#nu-password')?.value || '').trim();
    if (!pw) return toast('密码为空', 'warn');
    const ok = await copyText(pw);
    toast(ok ? '密码已复制' : '复制失败，请手动选中', ok ? 'ok' : 'error');
  });

  $('#nu-submit')?.addEventListener('click', async () => {
    const email = ($('#nu-email').value || '').trim();
    const role = $('#nu-role').value;
    const password = ($('#nu-password')?.value || '').trim();
    if (!email) return toast('请填写邮箱', 'warn');
    if (password.length < 8) return toast('密码至少 8 位', 'warn');
    try {
      const r = await api('/api/users', { method: 'POST', body: { email, role, password } });
      $('#modal-user-create').hidden = true;
      toast(`已创建账号 ${r.user.email}`, 'ok');
      await loadUsers();
    } catch (e) {
      toast(`创建失败：${e.message}`, 'error');
    }
  });

  document.addEventListener('click', async (ev) => {
    const copyBtn = ev.target.closest('[data-user-copy]');
    const pwBtn = ev.target.closest('[data-user-pw]');
    const roleBtn = ev.target.closest('[data-user-role]');
    const delBtn = ev.target.closest('[data-user-del]');
    if (!copyBtn && !pwBtn && !roleBtn && !delBtn) return;
    if (copyBtn) {
      const ok = await copyText(copyBtn.dataset.userCopy);
      toast(ok ? '账号 ID 已复制' : '复制失败', ok ? 'ok' : 'error');
      return;
    }
    if (pwBtn) {
      const id = pwBtn.dataset.userPw;
      const u = (state.userCache?.users || []).find((x) => x.id === id) || {};
      const pw = prompt(`为 ${u.email || id} 设置新密码（留空则随机生成）：`, '');
      if (pw === null) return;
      try {
        const r = await api(`/api/users/${id}`, { method: 'PATCH', body: { password: pw } });
        notifyNewPassword(r.user, r.password);
        await loadUsers();
      } catch (e) {
        toast(`修改失败：${e.message}`, 'error');
      }
      return;
    }
    if (roleBtn) {
      const id = roleBtn.dataset.userRole;
      const u = (state.userCache?.users || []).find((x) => x.id === id) || {};
      const next = prompt(`修改 ${u.email} 的角色：\n输入 super / admin / channel`, u.role || '');
      if (next === null) return;
      const role = next.trim().toLowerCase();
      if (!['super', 'admin', 'channel'].includes(role)) return toast('角色只能是 super / admin / channel', 'warn');
      try {
        await api(`/api/users/${id}`, { method: 'PATCH', body: { role } });
        toast('角色已更新', 'ok');
        await loadUsers();
      } catch (e) {
        toast(`修改失败：${e.message}`, 'error');
      }
      return;
    }
    if (delBtn) {
      const id = delBtn.dataset.userDel;
      const u = (state.userCache?.users || []).find((x) => x.id === id) || {};
      if (!confirm(`删除账号 ${u.email}？名下 Google 账号会解绑回公共池。`)) return;
      try {
        await api(`/api/users/${id}`, { method: 'DELETE' });
        toast('已删除', 'ok');
        await loadUsers();
      } catch (e) {
        toast(`删除失败：${e.message}`, 'error');
      }
    }
  });

  function toastAssignResult(r) {
    const n = r.assigned?.length || 0;
    const ex = r.exhausted?.length || 0;
    if (n) toast(`已分配 ${n} 个代理${ex ? `，${ex} 个账号因池耗尽保持直连` : ''}`, 'ok');
    else if (ex) toast(`池子已耗尽：${ex} 个账号无法分配`, 'warn');
    else toast('没有需要分配的账号（都有代理了）', 'info');
  }

  $('#btn-pool-import').onclick = async () => {
    const text = $('#pool-import-text').value.trim();
    if (!text) {
      toast('先粘贴代理，每行一条', 'warn');
      return;
    }
    try {
      const r = await api('/api/proxies/import', { method: 'POST', body: { text } });
      const parts = [`新增 ${r.added}`];
      if (r.dupes) parts.push(`重复跳过 ${r.dupes}`);
      if (r.invalid?.length) parts.push(`无法解析 ${r.invalid.length}`);
      toast(`导入完成：${parts.join(' / ')}`, r.invalid?.length ? 'warn' : 'ok');
      if (r.invalid?.length) {
        $('#pool-import-hint').textContent = r.invalid.map((x) => `第${x.line}行无效`).join('；');
      } else {
        $('#pool-import-hint').textContent = '重复自动去重；导入后自动给无代理账号分配';
        $('#pool-import-text').value = '';
        $('#pool-import-box').open = false;
      }
      if (r.autoAssign) toastAssignResult(r.autoAssign);
      renderPool(r);
      scheduleRefresh(300);
    } catch (e) {
      toast(`导入失败：${e.message}`, 'error');
    }
  };

  $('#btn-pool-assign').onclick = async () => {
    try {
      const r = await api('/api/proxies/assign', { method: 'POST', body: {} });
      toastAssignResult(r);
      renderPool(r.pool);
      scheduleRefresh(300);
    } catch (e) {
      toast(`分配失败：${e.message}`, 'error');
    }
  };

  async function poolCheck(ids) {
    toast(`开始体检 ${ids.length} 条代理…`, 'info', 2000);
    try {
      const r = await api('/api/proxies/check', { method: 'POST', body: { ids } });
      toast(`体检完成：${r.alive} 正常 / ${r.dead} 失效`, r.dead ? 'warn' : 'ok');
      renderPool(r);
      scheduleRefresh(300);
    } catch (e) {
      toast(`体检失败：${e.message}`, 'error');
    }
  }

  $('#btn-pool-check-all').onclick = async () => {
    const r = await api('/api/proxies');
    if (!r.items.length) return toast('池子是空的', 'warn');
    poolCheck(r.items.map((x) => x.id));
  };
  $('#btn-pool-check-sel').onclick = () => {
    if (!poolSel.size) return toast('先勾选要体检的代理', 'warn');
    poolCheck([...poolSel]);
  };

  $('#btn-pool-unassign').onclick = async () => {
    if (!poolSel.size) return toast('先勾选要解绑的代理', 'warn');
    try {
      const r = await api('/api/proxies/unassign', { method: 'POST', body: { ids: [...poolSel] } });
      toast(`已解绑 ${r.unassigned} 条`, 'ok');
      poolSel.clear();
      renderPool(r);
      scheduleRefresh(300);
    } catch (e) {
      toast(`解绑失败：${e.message}`, 'error');
    }
  };

  $('#btn-pool-delete').onclick = async () => {
    if (!poolSel.size) return toast('先勾选要删除的代理', 'warn');
    if (!confirm(`确定删除选中的 ${poolSel.size} 条代理？已分配的会同时从账号上移除。`)) return;
    try {
      const r = await api('/api/proxies/delete', { method: 'POST', body: { ids: [...poolSel] } });
      toast(`已删除 ${r.removed} 条代理`, 'ok');
      poolSel.clear();
      renderPool(r);
      scheduleRefresh(300);
    } catch (e) {
      toast(`删除失败：${e.message}`, 'error');
    }
  };

  $('#pool-check-all').onchange = (e) => {
    const on = e.target.checked;
    $$('#pool-rows [data-px-check]').forEach((c) => {
      c.checked = on;
      const id = c.dataset.pxCheck;
      if (on) poolSel.add(id);
      else poolSel.delete(id);
    });
    $$('#pool-rows tr[data-pid]').forEach((tr) => tr.classList.toggle('px-checked', on));
    syncPoolSel();
  };

  /* 行内事件委托：勾选 / 单条体检 / 单条解绑 / 单条删除 */
  $('#pool-rows').addEventListener('change', (e) => {
    const c = e.target.closest('[data-px-check]');
    if (!c) return;
    const id = c.dataset.pxCheck;
    if (c.checked) poolSel.add(id);
    else poolSel.delete(id);
    c.closest('tr')?.classList.toggle('px-checked', c.checked);
    syncPoolSel();
  });
  $('#pool-rows').addEventListener('click', async (e) => {
    const chk = e.target.closest('[data-px-check-one]');
    const una = e.target.closest('[data-px-unassign]');
    const del = e.target.closest('[data-px-del]');
    if (chk) {
      poolCheck([chk.dataset.pxCheckOne]);
    } else if (una) {
      const r = await api('/api/proxies/unassign', { method: 'POST', body: { ids: [una.dataset.pxUnassign] } });
      toast('已解绑', 'ok');
      renderPool(r);
      scheduleRefresh(300);
    } else if (del) {
      if (!confirm('删除这条代理？若已分配会同时从账号上移除。')) return;
      const r = await api('/api/proxies/delete', { method: 'POST', body: { ids: [del.dataset.pxDel] } });
      poolSel.delete(del.dataset.pxDel);
      toast('已删除', 'ok');
      renderPool(r);
      scheduleRefresh(300);
    }
  });

  $('#btn-stop-all').onclick = async () => {
    const r = await api('/api/stop-all', { method: 'POST', body: {} });
    appendLog({ ts: Date.now(), level: 'warn', msg: `已关闭 ${r.closed} 个实例` });
    scheduleRefresh(300);
  };

  $$('[data-close]').forEach(
    (b) =>
      (b.onclick = () => {
        const m = b.closest('.modal');
        if (m) m.hidden = true;
      })
  );
  $$('.modal').forEach(
    (m) =>
      (m.onclick = (e) => {
        if (e.target === m) m.hidden = true;
      })
  );

  $('#q').oninput = (e) => {
    state.q = e.target.value.trim();
    /* 搜索是全局找人工具：非空即跳出母号子页扁平展示（含子号），
       否则子号永远搜不到。清空搜索不自动钻回去。 */
    if (state.q && state.masterView) state.masterView = null;
    scheduleRefresh(250);
  };
  $('#status-filter').onchange = (e) => {
    state.filter = e.target.value;
    loadAccounts();
  };
  /* 导入人下拉（2026-12-14）：只看「谁导入的号」——管理员各记各的，母号/子号都能筛 */
  $('#imported-filter')?.addEventListener('change', (e) => {
    state.importedFilter = e.target.value || '';
    state.selected.clear();
    syncScopeChip();
    loadAccounts();
  });
  /* 归属筛选条上的 × ：清掉渠道/导入人筛选（两者一起清，避免残留互相叠加） */
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-clear-scope]')) clearScopeFilters();
  });

  /* 隐藏无订阅母号切换（默认开启） */
  state.hideNoSub = safeStore.get('foogle-hide-nosub', '1') !== '0';
  if ($('#btn-hide-nosub')) {
    $('#btn-hide-nosub').onclick = () => {
      state.hideNoSub = !state.hideNoSub;
      safeStore.set('foogle-hide-nosub', state.hideNoSub ? '1' : '0');
      pruneSelection();
      renderAll();
    };
  }

  /* 隐藏死号 / 跳人机子号切换（默认开启） */
  state.hideDead = safeStore.get('foogle-hide-dead', '1') !== '0';
  if ($('#btn-hide-dead')) {
    $('#btn-hide-dead').onclick = () => {
      state.hideDead = !state.hideDead;
      safeStore.set('foogle-hide-dead', state.hideDead ? '1' : '0');
      pruneSelection();
      renderAll();
      redrawContainer();
    };
  }

  /* 钻取导航：进母号子页清选择（跨层批量事故保险丝），退回外层同理 */
  function enterMaster(id) {
    state.masterView = id;
    state.selected.clear();
    renderAll();
  }
  function exitMaster() {
    state.masterView = null;
    state.selected.clear();
    renderAll();
  }
  if (typeof window !== 'undefined') window.__drill = { enterMaster, exitMaster }; // 调试/测试钩子

  /* 主题切换（浅色/深色）与底部任务日志栏折叠 */
  const applyTheme = (theme) => {
    const t = theme === 'light' ? 'light' : 'dark';
    if (document.documentElement) document.documentElement.dataset.theme = t;
    safeStore.set('foogle-theme', t);
  };
  applyTheme(safeStore.get('foogle-theme', 'dark'));
  if ($('#btn-theme')) {
    $('#btn-theme').onclick = () => {
      const cur = document.documentElement?.dataset?.theme === 'light' ? 'light' : 'dark';
      applyTheme(cur === 'light' ? 'dark' : 'light');
    };
  }

  let dockCollapsed = safeStore.get('foogle-dock', 'open') === 'collapsed';
  const applyDock = (collapsed) => {
    dockCollapsed = Boolean(collapsed);
    const layout = $('#accounts-layout');
    const btn = $('#btn-toggle-dock');
    if (layout) layout.classList.toggle('dock-collapsed', dockCollapsed);
    if (btn) btn.textContent = dockCollapsed ? '展开' : '收起';
    safeStore.set('foogle-dock', dockCollapsed ? 'collapsed' : 'open');
  };
  applyDock(dockCollapsed);
  if ($('#btn-toggle-dock')) {
    $('#btn-toggle-dock').onclick = () => applyDock(!dockCollapsed);
  }

  /* 母号信息卡交互：母号启动/登录/Roxy绑定走 sharedActionClick 契约，面包屑返回外层 */
  $('#master-card').addEventListener('click', (e) => {
    if (e.target.closest('[data-back-masters]')) {
      exitMaster();
      return;
    }
    const detail = e.target.closest('button[data-detail]');
    if (detail) {
      openDrawer(detail.dataset.detail);
      return;
    }
    sharedActionClick(e);
  });

  /* 未纳管家庭成员区：补充/踢出——masterId 就是当前钻取的母号 */
  $('#unmanaged-box').addEventListener('click', (e) => {
    const mid = state.masterView;
    if (!mid) return;
    const supp = e.target.closest('button[data-um-supp]');
    if (supp) {
      openSupplement(mid, supp.dataset.umSupp, supp.dataset.umEmail || '');
      return;
    }
    const kick = e.target.closest('button[data-um-kick]');
    if (kick) {
      kickMember(mid, kick.dataset.umKick, kick.dataset.umHref || '', kick);
    }
  });

  /* 行内交互（按钮） */
  $('#rows').addEventListener('click', (e) => {
    const drill = e.target.closest('button[data-drill]');
    if (drill) {
      enterMaster(drill.dataset.drill);
      return;
    }
    const sep = e.target.closest('button[data-sep-toggle]');
    if (sep) {
      state.standaloneOpen = !state.standaloneOpen;
      renderRows();
      return;
    }
    const detail = e.target.closest('button[data-detail]');
    if (detail) {
      openDrawer(detail.dataset.detail);
      return;
    }
    sharedActionClick(e);
  });

  /* 抽屉内交互：复制密钥走专用通道，动作按钮与行内共用同一套 data-* 契约 */
  $('#jobs').addEventListener('click', (e) => {
    const answer = e.target.closest('button[data-container-answer]');
    if (answer) answerContainerJob(answer);
  });
  $('#drawer').addEventListener('change', (e) => {
    const input = e.target;
    if (input.matches('[data-container-all]')) drawerState.picker.all(input.checked);
    else if (input.matches('[data-container-kid]')) drawerState.picker.toggle(input.dataset.containerKid, input.checked);
    else return;
    redrawContainer();
  });
  $('#drawer').addEventListener('click', (e) => {
    const answer = e.target.closest('button[data-container-answer]');
    if (answer) { answerContainerJob(answer); return; }
    const batch = e.target.closest('button[data-container-action]');
    if (batch) { runContainerBatch(batch.dataset.containerAction); return; }
    const inv = e.target.closest('button[data-container-invite]');
    if (inv && drawerState.id && drawerState.picker.parentId === drawerState.id) {
      const pickedIds = new Set(drawerState.picker.ids());
      const picked = (drawerState.acc?.containerChildren || []).filter((k) => pickedIds.has(k.id));
      inviteSelectedChildren(drawerState.id, picked);
      return;
    }
    const accSel = e.target.closest('button[data-container-accept]');
    if (accSel && drawerState.id && drawerState.picker.parentId === drawerState.id) {
      const pickedIds = new Set(drawerState.picker.ids());
      const picked = (drawerState.acc?.containerChildren || []).filter((k) => pickedIds.has(k.id));
      acceptSelectedChildren(picked);
      return;
    }
    const kickSel = e.target.closest('button[data-container-kick]');
    if (kickSel && drawerState.id && drawerState.picker.parentId === drawerState.id) {
      const pickedIds = new Set(drawerState.picker.ids());
      const picked = (drawerState.acc?.containerChildren || []).filter((k) => pickedIds.has(k.id));
      kickSelectedChildren(drawerState.id, picked);
      return;
    }
    const rmSel = e.target.closest('button[data-container-remove]');
    if (rmSel && drawerState.id && drawerState.picker.parentId === drawerState.id) {
      const pickedIds = new Set(drawerState.picker.ids());
      const picked = (drawerState.acc?.containerChildren || []).filter((k) => pickedIds.has(k.id));
      removeSelectedChildren(picked);
      return;
    }
    const cp = e.target.closest('button[data-copy-key]');
    if (cp) {
      copyDrawerSecret(cp.dataset.copyKey);
      return;
    }
    const kick = e.target.closest('button[data-kick-name]');
    if (kick) {
      kickMember(drawerState.id, kick.dataset.kickName, kick.dataset.kickHref || '', kick);
      return;
    }
    const cancelInv = e.target.closest('button[data-cancel-inv]');
    if (cancelInv) {
      cancelInvitation(drawerState.id, cancelInv.dataset.cancelInv, cancelInv);
      return;
    }
    const pull = e.target.closest('button[data-pull-child]');
    if (pull) {
      closeDrawer();
      openPullChild(pull.dataset.pullChild);
      return;
    }
    const supp = e.target.closest('button[data-supp-name]');
    if (supp) {
      openSupplement(drawerState.id, supp.dataset.suppName, supp.dataset.suppEmail || '');
      return;
    }
    const rtBtn = e.target.closest('button[data-agy-rt]');
    if (rtBtn) {
      const input = rtBtn.parentElement.querySelector('.agy-rt-input');
      saveAgyRt(drawerState.id, input ? input.value : '', rtBtn);
      return;
    }
    sharedActionClick(e);
  });
  $('#drawer-close').onclick = closeDrawer;
  $('#drawer-mask').onclick = closeDrawer;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && drawerState.id) closeDrawer();
  });

  /* 行内交互（勾选） */
  $('#rows').addEventListener('change', (e) => {
    const cb = e.target.closest('input[data-check]');
    if (cb) {
      const id = cb.dataset.check;
      if (cb.checked) state.selected.add(id);
      else state.selected.delete(id);
      renderAll();
    }
  });

  $$('[data-batch]').forEach((b) => (b.onclick = () => runBatch(b.dataset.batch)));

  if ($('#btn-batch-dead')) {
    $('#btn-batch-dead').onclick = async () => {
      const ids = [...state.selected];
      if (!ids.length) {
        toast('请先勾选要标记死号的账号（为防误伤不作用于空选）', 'warn');
        return;
      }
      const picked = (state.accounts || []).filter((a) => state.selected.has(a.id));
      const allDead = picked.length > 0 && picked.every((a) => a.screen?.state === 'dead' || a.status === 'dead');
      await setAccountsDead(ids, !allDead);
    };
  }

  /* 批量删除按页分义（2026-12-14 用户裁决）：
     子号页=假删除（标 deleted 藏出列表，窗口/会话不动，API 可恢复）；
     母号页=真删除（连指纹浏览器窗口一起删，子号降级独立号，不可恢复）。
     空选一律不作用于可见行（破坏性按钮必须显式勾选）。 */
  if ($('#btn-batch-del')) {
    $('#btn-batch-del').onclick = async () => {
      const ids = [...state.selected];
      if (!ids.length) {
        toast('请先勾选要删除的账号（为防误伤不作用于空选）', 'warn');
        return;
      }
      const picked = (state.accounts || []).filter((a) => state.selected.has(a.id));
      const preview = picked.slice(0, 10).map((a) => a.email).join('\n');
      const more = picked.length > 10 ? `\n… 等共 ${picked.length} 个` : '';
      const hard = state.kind === 'masters';
      const msg = hard
        ? `批量真删除 ${picked.length} 个母号/独立号？\n\n${preview}${more}\n\n· 账号记录删除（不可恢复）\n· 指纹浏览器窗口一并删除，窗内会话销毁\n· 名下子号自动降级为独立号（子号与池窗不动）\n· 占用代理释放回池`
        : `批量假删除 ${picked.length} 个账号？\n\n${preview}${more}\n\n· 从列表消失（记录保留在库中，API 可恢复）\n· Roxy 窗口与窗内登录会话完全不动\n· 占用代理/池槽位会释放回池`;
      if (!confirm(msg)) return;
      try {
        const r = await api('/api/accounts/delete', { method: 'POST', body: { ids, ...(hard ? {} : { soft: true }) } });
        const envNote = r.envs?.deletedWindows ? `，已删 ${r.envs.deletedWindows} 个指纹窗口` : '';
        const envErr = r.envs?.errors?.length ? `，${r.envs.errors.length} 个窗口删除失败` : '';
        appendLog({ ts: Date.now(), level: r.envs?.errors?.length ? 'warn' : 'ok', msg: hard ? `批量真删除 ${r.removed} 个账号${envNote}${envErr ? `（${r.envs.errors.join('；')}）` : ''}` : `批量假删除 ${r.removed} 个账号（窗口/会话未动）` });
        toast(`已${hard ? '真删除' : '假删除'} ${r.removed} 个账号${envNote}${envErr}`, r.envs?.errors?.length ? 'warn' : 'ok');
        state.selected.clear();
        await loadAccounts();
        scheduleRefresh(300);
      } catch (e) {
        toast(`批量删除失败：${e.message}`, 'error');
      }
    };
  }

  if ($('#btn-cleanup-dead')) {
    /* 清理死号：dryRun 拿名单预览 → confirm → 真删。
       作用域=全部子号/独立号（母号永不自动清）；死号口径与服务端 deadReasonOf 同源 */
    $('#btn-cleanup-dead').onclick = async () => {
      const btn = $('#btn-cleanup-dead');
      btn.disabled = true;
      try {
        const prev = await api('/api/accounts/cleanup-dead', { method: 'POST', body: { dryRun: true, scope: 'children' } });
        if (!prev.count) {
          toast('没有发现死号', 'ok');
          appendLog({ ts: Date.now(), level: 'info', msg: '清理死号：扫描完成，无死号' });
          return;
        }
        const preview = prev.dead.slice(0, 10).map((x) => `${x.email}（${x.reason}${x.parentId ? '，将经母号踢出家庭' : ''}）`).join('\n');
        const more = prev.count > 10 ? `\n… 等共 ${prev.count} 个` : '';
        const kickNote = prev.kickCount ? `\n\n其中 ${prev.kickCount} 个仍在母号家庭组内，会走协议踢出后自动删除` : '';
        if (!confirm(`发现 ${prev.count} 个死号，确认从系统删除吗？\n\n${preview}${more}${kickNote}`)) return;
        const r = await api('/api/accounts/cleanup-dead', { method: 'POST', body: { scope: 'children' } });
        appendLog({ ts: Date.now(), level: 'ok', msg: `清理死号完成：直接删除 ${r.removed} 个${r.kicked ? `，另 ${r.kicked} 个排入母号踢出流程` : ''}` });
        toast(`已清理 ${r.removed} 个死号${r.kicked ? `（${r.kicked} 个踢出家庭后自动删）` : ''}`, 'ok');
        scheduleRefresh(200);
      } catch (e) {
        appendLog({ ts: Date.now(), level: 'error', msg: `清理死号失败: ${e.message}` });
        toast(`清理死号失败：${e.message}`, 'error');
      } finally {
        btn.disabled = false;
      }
    };
  }

  /* CPA 凭证导出：勾选账号 → zip 下载（base64 → blob） */
  $('#btn-export-cpa').onclick = async () => {
    const ids = [...state.selected];
    if (!ids.length) { toast('先勾选要导出的账号', 'error'); return; }
    try {
      toast('正在导出 CPA 凭证（逐号刷新 access token）…', 'info', 2500);
      const format = document.getElementById('export-cpa-format')?.value || 'cpa';
      const r = await api('/api/export-cpa', { method: 'POST', body: { ids, format } });
      /* 单文件直存 .json；多文件才 zip */
      let blob, filename;
      if (r.file) {
        blob = new Blob([r.file.content], { type: 'application/json' });
        filename = r.file.name;
      } else {
        const bin = atob(r.zip);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        blob = new Blob([bytes], { type: 'application/zip' });
        filename = `cpa-${format}-${r.count}.zip`;
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      const skipNote = r.skipped?.length ? `，跳过 ${r.skipped.length}（${r.skipped.map((x) => x.email.split('@')[0]).join('、')}）` : '';
      appendLog({ ts: Date.now(), level: 'ok', msg: `CPA 导出 ${r.count} 个账号${skipNote}` });
      toast(`CPA 导出 ${r.count} 个账号${skipNote}`, 'ok', 5000);
    } catch (e) {
      toast(`CPA 导出失败：${e.message}`, 'error');
      appendLog({ ts: Date.now(), level: 'error', msg: `CPA 导出失败: ${e.message}` });
    }
  };

  /* 账号推送（2026-12-14）：勾选账号 → 授权凭证推到配置的目标号池。
     资格判据 = agy.refreshToken（非密钥视图下是布尔）；无授权的列出跳过清单。 */
  async function openPush() {
    const ids = [...state.selected];
    if (!ids.length) { toast('请先勾选要推送的账号', 'warn'); return; }
    let targets = [];
    try {
      const r = await api('/api/push/targets');
      targets = (r.targets || []).filter((t) => t.enabled);
    } catch (e) {
      toast(`推送目标读取失败：${e.message}`, 'error');
      return;
    }
    if (!targets.length) {
      toast('没有可用的推送目标——先去设置页配置 MatrixRouter（基址 + token）', 'warn', 5200);
      return;
    }
    const sel = $('#push-target');
    sel.innerHTML = targets
      .map((t) => `<option value="${esc(t.id)}"${t.tokenSet ? '' : ' disabled'}>${esc(t.name)}${t.tokenSet ? '' : '（未配 token）'}</option>`)
      .join('');
    const picked = (state.accounts || []).filter((a) => state.selected.has(a.id));
    const ok = picked.filter((a) => a.agy?.refreshToken);
    const bad = picked.filter((a) => !a.agy?.refreshToken);
    $('#push-summary').innerHTML =
      `勾选 ${picked.length} 个：<b style="color:var(--ok)">${ok.length} 可推送</b>` +
      (bad.length ? ` · <b style="color:var(--warn,#d29922)">${bad.length} 无授权将跳过</b>` : '') +
      `<br>推送内容：refresh_token + 邮箱（label）+ 当前生效代理；服务端先拉名单去重，已入库的不会重推`;
    $('#push-skip-list').innerHTML = bad.length
      ? `<div class="imp-empty" style="text-align:left"><b>跳过（无授权）</b>${bad.slice(0, 12).map((a) => esc(a.email)).join('、')}${bad.length > 12 ? ` …等 ${bad.length} 个` : ''}</div>`
      : '';
    $('#btn-push-confirm').disabled = !ok.length;
    $('#modal-push').hidden = false;
  }
  $('#btn-push').onclick = openPush;

  $('#btn-push-confirm').onclick = async () => {
    const ids = [...state.selected].filter((id) => {
      const a = (state.accounts || []).find((x) => x.id === id);
      return a?.agy?.refreshToken;
    });
    if (!ids.length) { toast('所选账号都没有授权凭证可推', 'warn'); return; }
    const btn = $('#btn-push-confirm');
    btn.disabled = true;
    btn.textContent = '推送中…';
    try {
      const r = await api('/api/push', {
        method: 'POST',
        body: { target: $('#push-target').value, format: $('#push-format').value, proxyMode: $('#push-proxy').value, ids }
      });
      const fails = (r.results || []).filter((x) => !x.ok);
      const failNote = fails.length ? ` — ${fails.slice(0, 6).map((x) => `${x.email.split('@')[0]}:${x.error}`).join('；')}${fails.length > 6 ? ` …等${fails.length}` : ''}` : '';
      appendLog({
        ts: Date.now(),
        level: r.failed ? 'warn' : 'ok',
        msg: `推送 ${r.target}: 入库 ${r.pushed} · 已存在 ${r.duplicate} · 失败 ${r.failed}${r.aborted ? ' · 中途停推' : ''}${failNote}`
      });
      toast(`推送完成：入库 ${r.pushed} · 已存在 ${r.duplicate} · 失败 ${r.failed}`, r.failed ? 'warn' : 'ok', 6000);
      $('#modal-push').hidden = true;
      scheduleRefresh(400);
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `推送失败: ${e.message}` });
      toast(`推送失败：${e.message}`, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '推送';
    }
  };

  /* 设置页推送目标连通性：表单值优先，先测后存（同 roxy probe 模式） */
  const pushProbe = async (btn, out, body) => {
    btn.disabled = true;
    out.textContent = '测试中…';
    out.style.color = 'var(--dim)';
    try {
      const r = await api('/api/push/probe', { method: 'POST', body });
      if (r.ok) {
        out.style.color = 'var(--ok)';
        out.textContent = `✓ 连通 ${r.ms}ms${r.detail ? ` · ${r.detail}` : ''}`;
      } else {
        out.style.color = 'var(--err)';
        out.textContent = `✗ ${r.error || '连接失败'}${r.ms ? `（${r.ms}ms）` : ''}`;
      }
    } catch (e) {
      out.style.color = 'var(--err)';
      out.textContent = `✗ 请求失败：${e.message}`;
    } finally {
      btn.disabled = false;
    }
  };
  if ($('#btn-push-probe')) {
    $('#btn-push-probe').onclick = () =>
      pushProbe($('#btn-push-probe'), $('#cfg-push-probe-result'), {
        target: 'matrixrouter',
        baseUrl: $('#cfg-push-base').value.trim(),
        token: $('#cfg-push-token').value.trim()
      });
  }
  if ($('#btn-bykey-probe')) {
    $('#btn-bykey-probe').onclick = () =>
      pushProbe($('#btn-bykey-probe'), $('#cfg-bykey-probe-result'), {
        target: 'bykey',
        type: 'agyopen',
        baseUrl: $('#cfg-bykey-base').value.trim(),
        username: $('#cfg-bykey-user').value.trim(),
        password: $('#cfg-bykey-pass').value.trim()
      });
  }

  /* 导入弹窗 */
  $('#btn-sample').onclick = () => {
    $('#import-text').value = IMPORT_SAMPLE;
    resetImportSteps({ keepText: true });
    $('#import-text').focus();
  };
  $('#btn-preview').onclick = () => doPreview();
  $('#imp-confirm').onclick = doImport;

  /* 粘贴即预览：输入停顿 700ms 自动 dryRun —— 用户心智是「粘贴→确认」，
     不该被「先点预览」卡住（实测有用户对着禁用的确认按钮不知所措）。
     手动「预览」按钮保留，用于改完选项后强制重算。 */
  let previewTimer = 0;
  $('#import-text').addEventListener('input', () => {
    clearTimeout(previewTimer);
    if ($('#modal-import').hidden) return;
    previewTimer = setTimeout(() => doPreview({ silent: true }), 700);
  });
  $('#import-role').addEventListener('change', () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => doPreview({ silent: true }), 200);
  });
  $('#import-parent').addEventListener('change', () => {
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => doPreview({ silent: true }), 200);
  });

  if ($('#roxy-bind-q')) {
    $('#roxy-bind-q').addEventListener('input', () => {
      const q = String($('#roxy-bind-q').value || '').trim().toLowerCase();
      if (q && roxyBindState.pickedName && !roxyBindState.pickedName.toLowerCase().includes(q)) {
        roxyBindState.pickedDirId = '';
        roxyBindState.pickedName = '';
      }
      renderRoxyBindList();
    });
  }
  if ($('#btn-roxy-refresh')) $('#btn-roxy-refresh').onclick = () => fetchRoxyWindowsForModal();
  if ($('#roxy-bind-list')) {
    $('#roxy-bind-list').addEventListener('click', (e) => {
      const item = e.target.closest('.roxy-win-item');
      if (!item) return;
      roxyBindState.pickedDirId = item.dataset.roxyDir || '';
      roxyBindState.pickedName = item.dataset.roxyName || '';
      renderRoxyBindList();
    });
  }
  if ($('#btn-roxy-bind-only')) $('#btn-roxy-bind-only').onclick = () => submitRoxyBind(false);
  if ($('#btn-roxy-bind-sync')) $('#btn-roxy-bind-sync').onclick = () => submitRoxyBind(true);

  /* Roxy 连通性测试：用表单里当前填的地址/key 测（没保存也能测），结果就地展示 */
  if ($('#btn-roxy-probe')) {
    $('#btn-roxy-probe').onclick = async () => {
      const btn = $('#btn-roxy-probe');
      const out = $('#cfg-roxy-probe-result');
      btn.disabled = true;
      out.textContent = '测试中…';
      out.style.color = 'var(--dim)';
      try {
        const r = await api('/api/roxy/probe', {
          method: 'POST',
          body: { baseUrl: $('#cfg-roxy-base').value.trim(), apiKey: $('#cfg-roxy-key').value.trim() }
        });
        if (r.ok) {
          out.style.color = 'var(--ok)';
          out.textContent = `✓ 连通 ${r.ms}ms${r.workspace ? ` · 团队「${r.workspace}」` : ''}（${r.baseUrl}）`;
        } else {
          out.style.color = 'var(--err)';
          out.textContent = `✗ ${r.error || '连接失败'}${r.detail ? ` — ${r.detail}` : ''}${r.ms ? `（${r.ms}ms）` : ''}`;
        }
      } catch (e) {
        out.style.color = 'var(--err)';
        out.textContent = `✗ 请求失败：${e.message}`;
      } finally {
        btn.disabled = false;
      }
    };
  }

  $('#btn-save-config').onclick = async () => {
    const patch = {
      maxConcurrentInstances: Number($('#cfg-concurrency').value) || 3,
      browserMode: $('#cfg-mode').value,
      headless: $('#cfg-headless').checked,
      ...($('#cfg-roxy-base')
        ? {
            roxy: {
              baseUrl: $('#cfg-roxy-base').value.trim(),
              apiKey: $('#cfg-roxy-key').value.trim()
            }
          }
        : {}),
      adspower: {
        baseUrl: $('#cfg-ads-base').value.trim(),
        apiKey: $('#cfg-ads-key').value.trim()
      },
      proxy: {
        upstream: $('#cfg-proxy-upstream').value.trim(),
        maxAccountsPerProxy: Math.max(1, Number($('#cfg-proxy-maxper').value) || 3)
      },
      keepBrowserOpenOnError: $('#cfg-keep').checked,
      autoProbe: {
        enabled: $('#cfg-autoprobe-enabled').checked,
        intervalMin: Math.max(5, Number($('#cfg-autoprobe-interval').value) || 60),
        autoClean: $('#cfg-autoprobe-clean').checked
      },
      attachEndpoint: $('#cfg-attach').value.trim(),
      sms: {
        enabled: $('#cfg-sms-enabled').checked,
        apiKey: $('#cfg-sms-key').value.trim(),
        service: $('#cfg-sms-service').value.trim() || 'go',
        country: Number($('#cfg-sms-country').value) || 0,
        minPrice: $('#cfg-sms-minprice').value === '' ? null : Number($('#cfg-sms-minprice').value),
        maxPrice: $('#cfg-sms-maxprice').value === '' ? null : Number($('#cfg-sms-maxprice').value),
        codeTimeoutMs: Math.max(30, Number($('#cfg-sms-timeout').value) || 90) * 1000,
        maxNumbers: Math.max(1, Number($('#cfg-sms-numbers').value) || 2),
        autoCancelOnFail: $('#cfg-sms-cancel').checked
      },
      family: {
        invitees: $('#cfg-invitees').value
          .split(/[,;\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      },
      ...($('#cfg-push-enabled')
        ? {
            push: {
              targets: {
                matrixrouter: {
                  enabled: $('#cfg-push-enabled').checked,
                  baseUrl: $('#cfg-push-base').value.trim(),
                  token: $('#cfg-push-token').value.trim(),
                  group: $('#cfg-push-group').value || 'shared'
                },
                ...($('#cfg-bykey-enabled')
                  ? {
                      bykey: {
                        type: 'agyopen',
                        enabled: $('#cfg-bykey-enabled').checked,
                        baseUrl: $('#cfg-bykey-base').value.trim(),
                        batch: $('#cfg-bykey-batch').value.trim(),
                        username: $('#cfg-bykey-user').value.trim(),
                        password: $('#cfg-bykey-pass').value.trim()
                      }
                    }
                  : {})
              }
            }
          }
        : {})
    };
    try {
      await api('/api/config', { method: 'PATCH', body: patch });
      appendLog({ ts: Date.now(), level: 'ok', msg: '设置已保存' });
      toast('设置已保存', 'ok');
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `保存设置失败: ${e.message}` });
    }
  };

  /* 自动化页：死号清理卡独立保存（只 PATCH autoProbe，不动其他配置） */
  $('#btn-autoprobe-save').onclick = async () => {
    try {
      await api('/api/config', {
        method: 'PATCH',
        body: {
          autoProbe: {
            enabled: $('#cfg-autoprobe-enabled').checked,
            intervalMin: Math.max(5, Number($('#cfg-autoprobe-interval').value) || 60),
            autoClean: $('#cfg-autoprobe-clean').checked
          }
        }
      });
      appendLog({ ts: Date.now(), level: 'ok', msg: '周期死号清理已保存' });
      toast('已保存', 'ok');
      loadConfig();
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `保存失败: ${e.message}` });
      toast(`保存失败: ${e.message}`, 'err');
    }
  };

  /* 自动化页：母号自动拉子号卡独立保存 */
  $('#btn-autoassign-save').onclick = async () => {
    try {
      await api('/api/config', {
        method: 'PATCH',
        body: {
          autoAssign: {
            enabled: $('#cfg-autoassign-enabled').checked,
            perMaster: Math.max(1, Math.min(5, Number($('#cfg-autoassign-per').value) || 1))
          }
        }
      });
      appendLog({ ts: Date.now(), level: 'ok', msg: `母号自动拉子号已保存（${$('#cfg-autoassign-enabled').checked ? '启用' : '停用'}）` });
      toast('已保存', 'ok');
      loadConfig();
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `保存失败: ${e.message}` });
      toast(`保存失败: ${e.message}`, 'err');
    }
  };

  /* 自动化页：账号自动推送号池卡独立保存（2026-12-14 独立自动化） */
  $('#btn-autopush-save').onclick = async () => {
    try {
      await api('/api/config', {
        method: 'PATCH',
        body: {
          autoPush: {
            enabled: $('#cfg-autopush-enabled').checked,
            intervalMin: Math.max(1, Math.min(1440, Number($('#cfg-autopush-interval').value) || 1)),
            target: $('#cfg-autopush-target').value || 'all',
            proxyMode: $('#cfg-autopush-proxymode').value || 'keep'
          }
        }
      });
      appendLog({ ts: Date.now(), level: 'ok', msg: `账号自动推送已保存（${$('#cfg-autopush-enabled').checked ? '启用' : '停用'}，周期 ${$('#cfg-autopush-interval').value || 1} 分钟）` });
      toast('已保存', 'ok');
      loadConfig();
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `保存失败: ${e.message}` });
      toast(`保存失败: ${e.message}`, 'err');
    }
  };

  /* 自动化页：导入流水线卡独立保存 */
  $('#btn-autoimport-save').onclick = async () => {
    try {
      await api('/api/config', {
        method: 'PATCH',
        body: {
          autoImport: {
            enabled: $('#cfg-autoimport-enabled').checked,
            scope: $('#cfg-autoimport-scope').value
          }
        }
      });
      appendLog({ ts: Date.now(), level: 'ok', msg: `导入流水线已保存（${$('#cfg-autoimport-enabled').checked ? '启用' : '停用'}）` });
      toast('已保存', 'ok');
      loadConfig();
    } catch (e) {
      appendLog({ ts: Date.now(), level: 'error', msg: `保存失败: ${e.message}` });
      toast(`保存失败: ${e.message}`, 'err');
    }
  };

  $('#btn-sms-countries').onclick = async () => {
    const btn = $('#btn-sms-countries');
    btn.disabled = true;
    $('#cfg-sms-meta').textContent = '刷新中…';
    try {
      await loadSmsCountries(true);
      appendLog({ ts: Date.now(), level: 'ok', msg: '国家列表已刷新' });
    } finally {
      btn.disabled = false;
    }
  };

  $('#btn-sms-test').onclick = async () => {
    const btn = $('#btn-sms-test');
    const meta = $('#cfg-sms-meta');
    btn.disabled = true;
    meta.textContent = '查询中…';
    try {
      const r = await api('/api/sms/balance', {
        method: 'POST',
        body: {
          apiKey: $('#cfg-sms-key').value.trim(),
          service: $('#cfg-sms-service').value.trim() || 'go',
          country: Number($('#cfg-sms-country').value) || 0
        }
      });
      meta.textContent = r.ok ? `余额 ${r.balance}` : `失败：${r.error}`;
      appendLog({ ts: Date.now(), level: r.ok ? 'ok' : 'error', msg: r.ok ? `SMSBower 余额 ${r.balance}` : `SMSBower 探测失败: ${r.error}` });
    } catch (e) {
      meta.textContent = `失败：${e.message}`;
    } finally {
      btn.disabled = false;
    }
  };

  $('#btn-clear-log').onclick = () => {
    $('#logs').innerHTML = '';
    state.logLines = 0;
  };
}

/* ------------------------------- SSE ------------------------------- */
function connectStream() {
  const es = new EventSource('/api/events');
  es.addEventListener('log', (e) => appendLog(JSON.parse(e.data)));
  es.addEventListener('job', (e) => {
    try {
      const job = JSON.parse(e.data);
      state.jobs = [job, ...state.jobs.filter(j => j.id !== job.id)];
      notifyJobOutcome(job);
      renderJobs();
    } catch {
      /* 事件体异常不影响刷新 */
    }
    scheduleRefresh(300);
  });
  es.addEventListener('jobs', (e) => {
    state.jobs = JSON.parse(e.data);
    renderJobs();
  });
  es.addEventListener('account', (e) => {
    const upd = JSON.parse(e.data);
    const idx = state.accounts.findIndex((a) => a.id === upd.id);
    if (idx >= 0) {
      state.accounts[idx] = { ...state.accounts[idx], ...upd };
      rebuildModel();
      renderAll();
    } else scheduleRefresh(200);
    /* 抽屉开着同一个号时跟着刷新（状态变化/侦察结果落库都会触发） */
    if (drawerState.id && (upd.id === drawerState.id || upd.parentId === drawerState.id ||
      drawerState.acc?.containerChildren?.some(k => k.id === upd.id))) refreshDrawer();
  });
  es.addEventListener('accounts', () => {
    scheduleRefresh(400);
    if (drawerState.acc?.role === 'master') refreshDrawer();
  });
  es.onerror = () => {
    /* 浏览器会自动重连 */
  };
}

/* 顶栏当前登录账号 + 退出登录 */
function renderWhoami() {
  const el = $('#whoami');
  if (!el || !state.me) return;
  el.hidden = false;
  el.innerHTML = `<span>${esc(state.me.email)}</span><span class="who-role">${esc(state.me.roleLabel || state.me.role)}</span><button class="who-out" id="btn-logout" type="button">退出</button>`;
  const out = $('#btn-logout');
  if (out) out.onclick = async () => {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch { /* ignore */ }
    location.href = '/login';
  };
}

/* 按角色显隐导航与按钮（服务端仍是权威判定；这里只避免点了才报 403） */
function applyCaps() {
  const caps = state.caps || {};
  const setHidden = (sel, hidden) => { const e = $(sel); if (e) e.hidden = hidden; };
  /* 渠道角色不会进到控制台（服务端 302 到 /qrs），这里只兜意外情况 */
  if (state.me?.role === 'channel') { location.href = '/qrs'; return; }
  setHidden('#nav-users', !caps.usersRead);
  $$('[data-need]').forEach((el) => {
    const need = el.dataset.need;
    if (need && !caps[need]) el.hidden = true;
  });
  /* 账号页里创建按钮：没有任何创建能力就隐藏 */
  const canCreate = caps.usersCreateChannel || caps.usersCreateAdmin || caps.usersCreateSuper;
  setHidden('#btn-user-create', !canCreate);
}

async function boot() {
  /* 登录态：先取 me/caps，再决定导航可见性。401 时整页跳登录（服务端已对页面 302，
     这里兜 API 侧 401，例如会话在打开后过期）。 */
  try {
    const me = await api('/api/auth/me');
    state.me = me.user || null;
    state.caps = me.caps || {};
  } catch (e) {
    if (e.status === 401) { location.href = '/login'; return; }
  }
  renderWhoami();
  applyCaps();
  bind();
  resetImportSteps({ keepText: false });
  /* 预载用户列表：账号行的「渠道归属」/「导入人」徽章要用它把 id 翻成邮箱 */
  if (state.caps?.usersRead) {
    try {
      const ur = await api('/api/users');
      state.userCache = { users: ur.users || [], roles: ur.roles || [], me: state.me };
    } catch { /* 读不到就显示 id */ }
  }
  fillImportedFilter();
  renderAll();
  try {
    const cfg = await api('/api/config');
    const sel = $('#status-filter');
    const labels = cfg.meta.statusLabels || {};
    sel.innerHTML =
      '<option value="">全部状态</option>' +
      Object.entries(labels)
        .map(([k, v]) => `<option value="${esc(k)}">${esc(v)}</option>`)
        .join('') +
      // 反重力伪状态（listAccounts 拦截，不走 acc.status）——树里区分封/净/未测
      '<option value="agy_banned">反重力已封</option>' +
      '<option value="agy_clean">反重力未封</option>' +
      '<option value="agy_unauthorized">反重力掉授权</option>' +
      '<option value="agy_unchecked">反重力未测</option>';
    state.config = cfg.config;
    state.meta = cfg.meta;
    if ((cfg.config.family?.invitees || []).length === 0) {
      appendLog({ ts: Date.now(), level: 'warn', msg: '提示：还没配置家庭邀请目标邮箱，可在「设置」里填写' });
    }
  } catch {
    /* ignore */
  }
  await loadInitialLogs();
  await loadAccounts();
  await loadConfig();
  connectStream();
}

boot();
