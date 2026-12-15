import crypto from 'node:crypto';
import path from 'node:path';
import { config, abs } from './config.js';
import { readJson, writeJsonAtomic, createMutex, safeName, ensureDir } from './util/fsx.js';
import { bus, logger } from './util/log.js';
import { dayKeyOf, dayStartMs, dayKeyRange, todayKey, isDayKey, DAY_TZ_LABEL } from './util/day.js';
import { parseProxy, maskProxy } from './proxy.js';
import {
  USER_ROLES,
  ROLE_LABEL,
  makeUserId,
  isValidUserId,
  makePassword,
  hashPassword,
  verifyPassword,
  makeSessionToken,
  isValidSessionToken,
  SESSION_TTL_MS
} from './auth.js';

/* 测试可用 GUGUGAGA_DB / DATA_DIR 指向临时库，避免碰 data/db.json */
const dbPath = () => {
  if (process.env.GUGUGAGA_DB) return abs(process.env.GUGUGAGA_DB);
  const dir = process.env.DATA_DIR || config.dataDir;
  return abs(path.join(dir, 'db.json'));
};
const lock = createMutex();

export const STATUS = {
  pending: '待处理',
  launching: '启动中',
  running: '执行中',
  logged_in: '已登录',
  session_unconfirmed: '登录待核对',
  otp_required: '需二次验证码',
  sms_required: '需短信验证',
  needs_verification: '需人工验证',
  qr_challenge: '需二维码验证',
  no_account: '账号不存在',
  unknown: '未知',
  captcha: '人机验证',
  bad_password: '密码错误',
  blocked: '被风控拦截',
  suspended: '账号被停用',
  logged_out: '未登录',
  closed: '已关闭',
  dead: '死号',
  error: '出错'
};

/* ------------------------------------------------------------------ *
 * 账号模型 v2：一母多子
 * ------------------------------------------------------------------ */
export const DB_VERSION = 2;
export const ROLES = ['master', 'child', 'standalone'];
export const INVITE_STATES = ['none', 'pending', 'sent', 'joined', 'rejected', 'conflict'];

const EMPTY = { version: DB_VERSION, seq: 1, accounts: {}, proxies: {}, poolContainers: {}, qrStats: { counts: {}, log: [] } };

/** Google 家庭组 6 人含管理员 → 一个母号最多挂 5 个子号 */
export function defaultCapacity() {
  const n = Number(config?.family?.perAccountInviteLimit);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5;
}

/** 角色归一化：中英文都认；认不出返回 ''（由调用方决定报 bad_role 还是走默认） */
export function normRole(v) {
  const s = String(v ?? '').trim().toLowerCase();
  if (!s) return '';
  if (['master', '母', '母号', '主', '主号', 'owner', 'admin', '家长'].includes(s)) return 'master';
  if (['child', '子', '子号', '成员', 'member', 'sub', '附属'].includes(s)) return 'child';
  if (['standalone', '独立', '独立号', '单独', 'single', 'solo', '个体', '散号'].includes(s)) return 'standalone';
  return '';
}

/** 补齐 v2 新增字段；返回是否发生改动（幂等） */
export function applyAccountDefaults(acc, cap = defaultCapacity()) {
  let changed = false;
  const set = (k, v) => {
    if (acc[k] !== v) {
      acc[k] = v;
      changed = true;
    }
  };
  if (!ROLES.includes(acc.role)) {
    const inferred = normRole(acc.role) || (acc.parentId ? 'child' : 'standalone');
    set('role', ROLES.includes(inferred) ? inferred : 'standalone');
  }
  set('parentId', acc.parentId == null ? '' : String(acc.parentId));
  set('parentEmail', acc.parentEmail == null ? '' : String(acc.parentEmail).toLowerCase());
  if (!Number.isFinite(acc.capacity) || acc.capacity <= 0) set('capacity', cap);
  if (!INVITE_STATES.includes(acc.inviteState)) set('inviteState', 'none');
  set('groupKey', acc.groupKey == null ? '' : String(acc.groupKey));
  if (!Array.isArray(acc.history)) set('history', []);
  if (!acc.stats || typeof acc.stats !== 'object') {
    set('stats', { loginOk: 0, loginFail: 0, familySent: 0, paymentsClosed: 0 });
  }
  return changed;
}

/**
 * v1 → v2 迁移（纯函数，不碰磁盘，可重复执行）。
 * @returns {{db:object, changed:boolean, fromVersion:number, toVersion:number, migrated:number}}
 */
export function migrateDb(input) {
  const d = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const fromVersion = Number(d.version);
  const before = Number.isFinite(fromVersion) ? fromVersion : 0;
  let changed = false;

  if (!d.accounts || typeof d.accounts !== 'object' || Array.isArray(d.accounts)) {
    d.accounts = {};
    changed = true;
  }
  /* 代理池：与账号同库（共用一把锁、一次落盘），保证「分配」是原子操作 */
  if (!d.proxies || typeof d.proxies !== 'object' || Array.isArray(d.proxies)) {
    d.proxies = {};
    changed = true;
  }
  /* 子号池容器注册表：不与母号绑定的独立容器集群（2026-12-07 池化改造）。
     形状 { <poolId>: {id,name,dirId,proxy,createdAt,capacity} }——与账号/代理同锁 */
  if (!d.poolContainers || typeof d.poolContainers !== 'object' || Array.isArray(d.poolContainers)) {
    d.poolContainers = {};
    changed = true;
  }
  /* 扫码台身份统计（qrStats）不进迁移——懒初始化：recordQrScan 首写时创建，
     qrStatsSnapshot 容忍缺键。否则老库/测试夹具一读就触发迁移落盘，
     踩「dryRun 不写库」契约（2026-12-12 实证）。 */
  const seq = Number(d.seq);
  if (!Number.isFinite(seq) || seq < 1) {
    d.seq = 1;
    changed = true;
  } else if (typeof d.seq !== 'number') {
    d.seq = seq;
    changed = true;
  }

  const cap = defaultCapacity();
  let migrated = 0;
  for (const [id, acc] of Object.entries(d.accounts)) {
    if (!acc || typeof acc !== 'object' || Array.isArray(acc)) {
      delete d.accounts[id];
      changed = true;
      continue;
    }
    if (!acc.id) {
      acc.id = id;
      changed = true;
    }
    if (!acc.email) {
      acc.email = String(id);
      changed = true;
    }
    if (applyAccountDefaults(acc, cap)) {
      migrated++;
      changed = true;
    }
  }

  // 第二遍：parentId 有、parentEmail 空 → 从被指向的账号回填；指向不存在 → 解除绑定
  for (const acc of Object.values(d.accounts)) {
    if (!acc.parentId) continue;
    const parent = d.accounts[acc.parentId];
    if (!parent) {
      acc.parentId = '';
      acc.parentEmail = '';
      if (acc.role === 'child') acc.role = 'standalone';
      changed = true;
      continue;
    }
    if (!acc.parentEmail) {
      acc.parentEmail = String(parent.email || '').toLowerCase();
      changed = true;
    }
  }

  if (before !== DB_VERSION) changed = true;
  if (d.version !== DB_VERSION) {
    d.version = DB_VERSION;
    changed = true;
  }
  return { db: d, changed, fromVersion: before, toVersion: DB_VERSION, migrated };
}

/** 读库并按需迁移；persistMigration=false 时连版本升级也不落盘（dryRun 用） */
function loadDb({ persistMigration = true } = {}) {
  const raw = readJson(dbPath(), null);
  const base = raw && typeof raw === 'object' ? raw : structuredClone(EMPTY);
  const m = migrateDb(base);
  if (m.changed && persistMigration) {
    try {
      writeJsonAtomic(dbPath(), m.db);
    } catch (e) {
      logger.warn?.(`db 迁移落盘失败: ${e.message}`);
    }
  }
  return m.db;
}

function db() {
  return loadDb();
}

function persist(d) {
  writeJsonAtomic(dbPath(), d);
  return d;
}

export function idForEmail(email) {
  return crypto.createHash('sha256').update(String(email).toLowerCase().trim()).digest('hex').slice(0, 12);
}

export function fpSeedFor(email) {
  return crypto.createHash('sha256').update(`fp:${String(email).toLowerCase().trim()}`).digest('hex').slice(0, 16);
}

/* ------------------------------------------------------------------ *
 * 账号导入解析（极度容错）
 * ------------------------------------------------------------------ */
const RE_EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
// 裸 32 位小写/大写 base32 也算 2FA；纯数字不算（避免吃掉端口/订单号）
const RE_TOTP = /^(?:[A-Za-z2-7]{16,64}={0,6}|otpauth:\/\/.*)$/;
const RE_HOST_PORT = /^[A-Za-z0-9.-]+:\d{2,5}$/;
const RE_IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

/** 2.2 空占位：不区分大小写、先去引号再比对 */
const NOISE = new Set([
  'null', 'nil', 'none', 'n/a', 'na', 'undefined',
  '-', '--', '---', '—', '–',
  "'", '"', "''", '""', '``',
  '无', '空', '未知', '(空)', '【空】', '（空）',
  '/', '\\', '\\n', 'none.'
]);

/** 只有裸字段名（明显是「键」而不是值）时才当噪声吞掉，避免吃掉真密码 */
const BARE_KEYS = new Set([
  'email', 'mail', '账号', '帐号', '邮箱',
  'totp', '2fa', 'otp', 'secret', '密钥',
  'proxy', '代理', 'ip',
  'recovery', '辅助邮箱',
  'label', '备注', 'tag', '标签',
  'role', '角色', 'parent', '母号'
]);

function dequote(s) {
  const t = String(s ?? '').trim();
  if (t.length >= 2) {
    const a = t[0];
    const b = t[t.length - 1];
    if ((a === '"' && b === '"') || (a === "'" && b === "'") || (a === '`' && b === '`')) {
      return t.slice(1, -1).trim();
    }
  }
  return t;
}

/** 2.2 → '' 或归一化后的值 */
export function normalizeToken(tok) {
  const v = dequote(tok);
  if (!v) return '';
  const low = v.toLowerCase();
  if (NOISE.has(low)) return '';
  if (BARE_KEYS.has(low)) return '';
  return v;
}

/* ------------------------- 2.3 显式键值 ------------------------- */
const KV_MAP = [
  [['email', 'mail', 'e-mail', '账号', '帐号', '邮箱', '用户名'], 'email'],
  [['password', 'passwd', 'pass', 'pwd', '密码', '口令'], 'password'],
  [['totp', '2fa', '2-fa', 'otp', 'secret', '密钥', '二次验证'], 'totp'],
  [['proxy', 'proxyurl', '代理', 'ip'], 'proxy'],
  [['recovery', 'recover', 'backup', '辅助邮箱', '恢复邮箱'], 'recovery'],
  [['label', 'tag', 'note', '备注', '标签', '标记'], 'label'],
  [['role', '角色', '身份'], 'role'],
  [['parent', 'master', 'parentemail', '母号', '父', '上级', '主号'], 'parentEmail'],
  [['group', 'groupkey', '分组', '组', '标签组'], 'groupKey'],
  [['refreshtoken', 'refresh_token', 'rtoken', 'agyrt', '刷新令牌', '授权令牌'], 'refreshToken']
];

const KV_LOOKUP = new Map();
for (const [names, field] of KV_MAP) for (const n of names) KV_LOOKUP.set(n.toLowerCase(), field);

/** 2.3 → {key, value} 或 null；key 已映射成字段名 */
export function parseKeyValue(tok) {
  const raw = String(tok ?? '').trim();
  const m = raw.match(/^([^=:\s]{1,24})\s*[:=]\s*([\s\S]*)$/);
  if (!m) return null;
  const field = KV_LOOKUP.get(m[1].trim().toLowerCase());
  if (!field) return null;
  let value = normalizeToken(m[2]);
  if (/^[=\-—–―−‒‑/\\|]+$/.test(value)) value = ''; // 只剩分隔符残渣，当空值
  return { key: field, value, rawKey: m[1].trim(), raw };
}

/**
 * 在整行里扫 key=value / key:value（2.3 最高优先级）。
 * 命中的片段从行里摘掉，剩下的交给分隔符探测，这样 `密码=pass 2fa=xxx` 这种
 * 用单个空格混排的行也能正确拆。
 */
function extractKeyValues(raw) {
  const fields = {};
  const src = String(raw ?? '');
  // key 允许以数字开头（2fa / 2FA），也允许中文
  // 前缀除了空白/常见分隔符，还接受「≥2 个连写分隔符」的残渣（`----role=child`），
  // 单个 '-' 不算前缀，避免把 `my-password=x` 这种正文误当键值
  const re = /(^|[\s|｜;；,，、:\t]|[-–—―−‒‑=]{2,})([A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5_-]{0,23})\s*([:=])\s*/g;
  let rest = '';
  let last = 0;
  let m;
  while ((m = re.exec(src))) {
    const kvStart = m.index + m[1].length;
    // 值不能跨过 `--` 分隔符（`role=child----parent=y` 里 child 后面就是新片段），
    // 但单个 '-' 要留给 `2fa=YIV4-JDR4-…` 这种分组密钥与带连字符的密码
    const vm = /^(?!=)(?:(?!--)[^\s|｜;；,，、])+/.exec(src.slice(re.lastIndex));
    if (!vm) {
      // 只前进 1 个字符：key 字符类含 '-'，贪婪会吃掉 `pw----role` 整个片段，
      // 整段跳过就再也扫不到后面的 role=。逐字符重试才能捞回来。
      re.lastIndex = kvStart + 1;
      continue;
    }
    const valueRaw = vm[0];
    const kv = parseKeyValue(`${m[2]}${m[3]}${valueRaw}`);
    if (!kv) {
      re.lastIndex = kvStart + 1;
      continue;
    }
    rest += src.slice(last, kvStart);
    last = re.lastIndex + valueRaw.length;
    re.lastIndex = last;
    if (kv.value !== '' && fields[kv.key] === undefined) fields[kv.key] = kv.value;
  }
  rest += src.slice(last);
  return { fields, rest };
}

/* ------------------------- 2.1 分隔符 ------------------------- */
const MASK = '\u0002';

/**
 * 切分前先做两层保护：
 *  1) 每 4 位用 '-' 分组的 32 位密钥（'-' 既是密钥分组符又是分隔符）
 *  2) scheme URL（保护其中的 ':' 与 '//'）
 */
function maskSpans(line) {
  const masks = [];
  const store = (v) => {
    masks.push(v);
    return `${MASK}${masks.length - 1}${MASK}`;
  };
  let text = String(line ?? '');
  text = text.replace(RE_SEG_SECRET, (m) => (isSegmentSecret(m) ? store(m) : m));
  // scheme 必须白名单：否则 `a@gmail.com----pw----socks5://…` 里的
  // `gmail.com----pw----socks5` 也能满足旧的 `[A-Za-z0-9+.-]*` 前缀，
  // 整段（连同分隔符）被吞进掩码，整行就再也切不开。
  text = text.replace(/(?<![A-Za-z0-9+.])(?:https?|socks4a?|socks5h?|ftps?|wss?):\/\/[^\s|｜;；,，、]+/gi, (m) =>
    store(m)
  );
  return { text, masks };
}

/** 递归还原（URL 掩码里可能还套着密钥掩码） */
function unmask(text, masks, guard = 0) {
  const out = String(text).replace(/\u0002(\d+)\u0002/g, (all, i) => {
    const v = masks[Number(i)];
    return v === undefined ? all : v;
  });
  if (out !== text && guard < 4 && /\u0002\d+\u0002/.test(out)) return unmask(out, masks, guard + 1);
  return out;
}

function firstEqualsDelim(s) {
  const re = /=+/g;
  let m;
  while ((m = re.exec(s))) {
    const len = m[0].length;
    if (len >= 2) return m.index;
    const before = m.index === 0 ? '' : s[m.index - 1];
    const after = m.index + 1 >= s.length ? '' : s[m.index + 1];
    if (m.index === 0 || after === '' || /\s/.test(before) || /\s/.test(after)) return m.index;
  }
  return -1;
}

function splitOnEquals(s) {
  const out = [];
  let cur = '';
  let i = 0;
  while (i < s.length) {
    if (s[i] !== '=') {
      cur += s[i];
      i++;
      continue;
    }
    let j = i;
    while (s[j] === '=') j++;
    const len = j - i;
    const before = i === 0 ? '' : s[i - 1];
    const after = j >= s.length ? '' : s[j];
    const isDelim = len >= 2 || i === 0 || after === '' || /\s/.test(before) || /\s/.test(after);
    if (!isDelim) {
      cur += s.slice(i, j);
      i = j;
      continue;
    }
    out.push(cur);
    cur = '';
    i = j;
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

const SEPARATORS = [
  /* 破折号统一类（2026-12-14 混合破折号实证 gray26220）：中文输入法产的 ---- 常混进
     全角/变体破折号（—-、——、-—），旧的三类各扫各的——detectSeparator 只会挑一类切，
     `a—-pw——rec----tok` 只按 — 切 → 密码变 `-pw`、尾段 `rec----tok` 粘死 → 密码错+2FA 丢。
     ≥2 个破折号字符（半角-/全角—/en–/水平线―/数学减−/数字线‒/不断行‑）的任意混排是一个分隔符；
     单个 - 留给密钥分组与密码内连字符，单个非半角破折号仍是老式单分隔符（email—pw 实证）。 */
  { name: 'dash', prio: 1, re: /[-–—―−‒‑]{2,}|[—–―−‒‑]/ },
  { name: 'equals', prio: 1, re: null },
  { name: 'tab', prio: 2, re: /\t/ },
  { name: 'pipe', prio: 3, re: /[|｜]/ },
  { name: 'semicolon', prio: 4, re: /[;；]/ },
  { name: 'comma', prio: 5, re: /[,，]/ },
  { name: 'ideographic', prio: 6, re: /、/ },
  { name: 'dcolon', prio: 7, re: /::/ },
  { name: 'colon', prio: 8, re: /:/ },
  { name: 'space', prio: 9, re: /\s{2,}/ }
];

function detectSeparator(text) {
  let best = null;
  for (const s of SEPARATORS) {
    const idx = s.re ? text.search(s.re) : firstEqualsDelim(text);
    if (idx < 0) continue;
    if (!best || idx < best.index || (idx === best.index && s.prio < best.prio)) {
      best = { ...s, index: idx };
    }
  }
  return best;
}

/**
 * 2.1 拆行：按优先级探测分隔符，命中即用，不要求长度一致；
 * 混用时以「最先出现的那一类」为准。
 * @returns {{tokens:string[], sep:string}}
 */
export function splitTokens(line) {
  const raw = String(line ?? '').trim();
  if (!raw) return { tokens: [], sep: '' };
  const { text, masks } = maskSpans(raw);
  const sep = detectSeparator(text);
  if (!sep) return { tokens: [unmask(text, masks).trim()], sep: '' };
  const parts = sep.re ? text.split(sep.re) : splitOnEquals(text);
  return { tokens: parts.map((t) => unmask(t, masks).trim()), sep: sep.name };
}

/** 把被 ':' 拆散的 host:port[:user:pass] / user:pass@host:port 重新拼回去 */
function mergeHostPort(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    const cur = tokens[i];
    const nxt = tokens[i + 1];
    const nxt2 = tokens[i + 2];
    const nxt3 = tokens[i + 3];
    if (!cur) {
      out.push(cur);
      continue;
    }
    if (
      nxt &&
      (RE_IPV4.test(cur) || /^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(cur)) &&
      /^\d{2,5}$/.test(nxt)
    ) {
      let merged = `${cur}:${nxt}`;
      let consumed = 1;
      if (nxt2 && nxt3 && !RE_EMAIL.test(nxt3) && !looksLikeProxy(nxt3)) {
        merged += `:${nxt2}:${nxt3}`;
        consumed = 3;
      } else if (nxt2 && !RE_EMAIL.test(nxt2) && !looksLikeProxy(nxt2) && /^\d{2,5}$/.test(nxt)) {
        merged += `:${nxt2}`;
        consumed = 2;
      }
      out.push(merged);
      i += consumed;
      continue;
    }
    // user:pass@host:port / user@host:port
    if (nxt && /^[^\s@]+@[A-Za-z0-9.-]+$/.test(nxt) && /^\d{2,5}$/.test(nxt2 || '')) {
      out.push(`${cur}:${nxt}:${nxt2}`);
      i += 2;
      continue;
    }
    if (nxt && /^[^\s@]+@[A-Za-z0-9.-]+$/.test(cur) && /^\d{2,5}$/.test(nxt)) {
      out.push(`${cur}:${nxt}`);
      i += 1;
      continue;
    }
    out.push(cur);
  }
  return out;
}

/** 2.4 代理形态：scheme / host:port / host:port:user:pass / user:pass@host:port */
function looksLikeProxy(tok) {
  if (!tok) return false;
  if (/^(https?|socks5h?|socks4a?):\/\//i.test(tok)) return true;
  if (RE_HOST_PORT.test(tok)) return true;
  if (/^[A-Za-z0-9.-]+:\d{2,5}:.+$/.test(tok)) return true; // host:port:user:pass
  if (/^[^\s@]+:[^\s@]+@[A-Za-z0-9.-]+:\d{2,5}$/.test(tok)) return true; // user:pass@host:port
  if (/^[^\s@]+@[A-Za-z0-9.-]+:\d{2,5}$/.test(tok)) return true; // user@host:port
  return false;
}

/* ------------------------- 2FA 密钥形态 ------------------------- */
/**
 * 32 位 base32 常被「每 4 位用 - 分组」书写（YIV4-JDR4-...），而 - 又是分隔符。
 * 这层在任何 split 之前把整串保护成占位 token，split 完再还原，绝不被切碎。
 * 形如 [A-Za-z2-7]{4}(-[A-Za-z2-7]{4}){3,}，且拼起来 16..64 位。
 */
const RE_SEG_SECRET = /(?<![A-Za-z0-9])[A-Za-z2-7]{4}(?:-[A-Za-z2-7]{4}){3,}(?![A-Za-z0-9])/g;

function isSegmentSecret(m) {
  const parts = m.split('-');
  if (parts.length < 4) return false;
  if (parts.some((p) => p.length !== 4)) return false;
  const joined = parts.join('');
  if (joined.length < 16 || joined.length > 64) return false;
  // 纯字母的 4 段串更像 label（test-case-with-here），要求有数字或足够长
  if (!/[2-7]/.test(joined) && parts.length < 6) return false;
  return true;
}

/** https://a.b/#SECRET 形态：取 # 后面的 base32（允许带 - 分组），& 之后截掉 */
function hashSecret(tok) {
  const m = String(tok ?? '').match(/#([A-Za-z2-7-]{16,80})(?=$|[&?;,\s])/);
  if (!m) return '';
  const s = m[1].replace(/-/g, '');
  return s.length >= 16 && s.length <= 64 ? s : '';
}

/**
 * 2FA 平台分享链接 → 裸 base32。
 *
 * 实证（2026-12-04 mohamed）：用户导入格式常写成
 *   email:password:https://2fa.fb.tools/2qqskqmllbrqmarsbdnvstdeikbom32v
 * 这类链接既不是 base32、也不是 otpauth://，老逻辑 looksLikeTotp 判 false →
 * 整条 URL 被丢到 password 或直接丢掉，导入后 totp 字段为空（2FA 静默丢失）。
 * 只认「路径最后一段 / # 后是合法 base32」的链接，避免把普通网址误当 2FA。
 */
function totpFromShareUrl(s) {
  if (!/^https?:\/\//i.test(s)) return '';
  const tail = s.includes('#')
    ? s.slice(s.indexOf('#') + 1).trim()
    : s.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() || '';
  const bare = tail.replace(/[\s-]/g, '').replace(/=+$/, '');
  if (bare.length < 16 || bare.length > 64) return '';
  if (!/^[A-Za-z2-7]+$/.test(bare)) return '';
  return bare.toUpperCase();
}

function looksLikeTotp(tok) {
  const s = String(tok ?? '').trim();
  if (!s) return false;
  if (/^otpauth:\/\//i.test(s)) return true;
  if (totpFromShareUrl(s)) return true;
  if (hashSecret(s)) return true;
  /*
   * '- 分组' 写法必须先过形状校验：组数 ≥4、每组等长、组长度 ∈ {4,8}。
   * 否则 `RDW-I8pRtaM3X-Noii`（3/9/4，组数 3）这种密码会被松散规则误判成 2FA，
   * 把真正的 32 位密钥挤到 password。
   */
  if (s.includes('-')) {
    const parts = s.split('-');
    const len = parts[0] ? parts[0].length : 0;
    const shaped =
      parts.length >= 4 &&
      (len === 4 || len === 8) &&
      parts.every((p) => p.length === len && /^[A-Za-z2-7]+$/.test(p));
    if (!shaped) return false;
  }
  const bare = s.replace(/[\s-]/g, '').replace(/=+$/, '');
  if (RE_TOTP.test(bare)) return true; // 严格 base32 / otpauth
  if (bare.length < 16 || bare.length > 64) return false;
  if (!/^[A-Za-z0-9]+$/.test(bare)) return false;
  if (/^\d+$/.test(bare)) return false; // 纯数字：不是 2FA
  if (!/[A-Za-z]/.test(bare)) return false;
  if (/^[A-Za-z2-7]+$/.test(bare)) return true;
  // 混了 0/1/8/9 的串：字母占多数才当 2FA，否则留给 password
  const letters = (bare.match(/[A-Za-z]/g) || []).length;
  return letters / bare.length >= 0.6;
}

/**
 * 存进 account.totp 的规范值：
 *  - otpauth:// 原样保留（totp.js 的 secretFromUri 负责取 secret）
 *  - 2FA 平台分享链接（https://2fa.fb.tools/<secret>）取路径末段/裸密钥
 *  - URL#SECRET 取 # 后的密钥
 *  - 分组写法去掉 - / 空格，还原成完整串（长度不变）
 */
export function normalizeTotpValue(tok) {
  const s = String(tok ?? '').trim();
  if (!s) return '';
  if (/^otpauth:\/\//i.test(s)) return s;
  const fromUrl = totpFromShareUrl(s);
  if (fromUrl) return fromUrl;
  const h = hashSecret(s);
  if (h) return h;
  let out = s.replace(/[\s-]/g, '');
  const amp = out.indexOf('&');
  if (amp > 0) out = out.slice(0, amp);
  return out;
}

/** Google OAuth refresh token：`1//` 前缀 + 长 base64url 体（1//05SBq1-… / 1//0gAAA…）。
   导出格式第五段就是这个——回导时必须认出来落 agy.refreshToken，否则按 leftover
   滑进 recovery/label，授权凭证静默丢失（2026-12-14 用户实证）。 */
function looksLikeRefreshToken(tok) {
  return /^1\/\/[A-Za-z0-9_\-.]{20,}$/.test(String(tok ?? '').trim());
}

/** split 之后的安全网：连续 ≥4 段 4-8 位 base32 碎片重拼回一个密钥 */
function mergeBase32Fragments(tokens) {
  const out = [];
  for (let i = 0; i < tokens.length; i++) {
    let run = [tokens[i]];
    let j = i;
    while (
      j + 1 < tokens.length &&
      /^[A-Za-z2-7]{4,8}$/.test(tokens[j + 1] || '') &&
      /^[A-Za-z2-7]{4,8}$/.test(tokens[j] || '')
    ) {
      j++;
      run.push(tokens[j]);
    }
    const joined = run.join('');
    const hasSignal = run.some((t) => /[2-7]/.test(t));
    if (run.length >= 4 && joined.length >= 16 && joined.length <= 64 && (hasSignal || run.length >= 6)) {
      out.push(joined);
      i = j;
      continue;
    }
    out.push(tokens[i]);
  }
  return out;
}

/* ------------------------- 2.5 段头 / 缩进 ------------------------- */
const RE_TREE = /^(?:[└├↳│]|[-+>])(?:[─\-–>]{1,2})?\s+/;

function stripIndent(raw) {
  const m = String(raw).match(/^([ \t\u00a0]*)([\s\S]*)$/);
  const lead = m[1];
  let body = m[2];
  let depth = (lead.match(/\t/g) || []).length;
  const spaces = lead.replace(/\t/g, '').length;
  depth = Math.max(depth, Math.floor(spaces / 2));
  const t = body.match(RE_TREE);
  if (t) {
    depth = Math.max(depth, 1);
    body = body.slice(t[0].length);
  }
  return { depth, body, indented: depth > 0 };
}

/**
 * 「顶格」判定：行首完全没有空白、也没有树形符才算顶格。
 * 老数据常写 1 个空格缩进（stripIndent 的 depth 阈值是 2 空格），
 * 对分组语义来说 1 个空格已经在缩进，必须按缩进算。
 */
function isIndentedLine(raw) {
  const s = String(raw ?? '');
  if (!s) return false;
  if (/^[ \t\u00a0]/.test(s)) return true;
  return RE_TREE.test(s.trimStart());
}

function parseHeader(trimmed) {
  // [a@gmail.com] / === a@gmail.com === / #master a@gmail.com
  let m = trimmed.match(/^\[([^\]]+)\]$/);
  if (m) return { email: dequote(m[1]).toLowerCase(), style: 'bracket' };
  m = trimmed.match(/^=+\s*([^\s=]+@[^\s=]+)\s*=+$/);
  if (m) return { email: dequote(m[1]).toLowerCase(), style: 'equals' };
  m = trimmed.match(/^#\s*(?:master|m|母号|主号)\s*[:：=]?\s*([^\s#]+.*)$/i);
  if (m) return { email: dequote(m[1]).trim().toLowerCase(), style: 'hash' };
  return null;
}

const blank = () => ({
  email: '',
  password: '',
  totp: '',
  refreshToken: '',
  proxy: '',
  recovery: '',
  label: '',
  roleRaw: '',
  parentEmail: '',
  groupKey: ''
});

/**
 * 单行内部解析（带上下文标记，供 parseImportLine / parseImportText 共用）
 * @returns {{kind:'blank'|'comment'|'end'|'header'|'record'|'error', ...}}
 */
function parseLineDetailed(line) {
  const rawStr = String(line ?? '');
  const trimmed = rawStr.trim();
  if (!trimmed) return { kind: 'blank' };

  if (/^#\s*end\s*$/i.test(trimmed) || /^\[\s*end\s*\]$/i.test(trimmed)) return { kind: 'end' };

  const header = parseHeader(trimmed);
  if (header) {
    if (!RE_EMAIL.test(header.email)) return { kind: 'comment' };
    return { kind: 'header', email: header.email, style: header.style, raw: trimmed, depth: 0 };
  }

  if (/^#/.test(trimmed) || /^\/\//.test(trimmed)) return { kind: 'comment' };

  const { depth, body, indented } = stripIndent(rawStr);
  const text = body.trim();
  if (!text) return { kind: 'blank' };

  const { fields, rest } = extractKeyValues(text);
  const { tokens, sep } = splitTokens(rest);

  const rec = blank();
  // 角色词（master / 母号 / 子号 …）与方括号分组（[A组]）必须在 normalizeToken 之前摘出来：
  // normalizeToken 会把 BARE_KEYS 里的词判成噪声直接丢掉，母号/子号/master/child 都在里面，
  // 晚一步就永远认不出角色，只能落成 standalone。
  const ROLE_WORDS = {
    master: 'master',
    母号: 'master',
    主号: 'master',
    child: 'child',
    子号: 'child',
    standalone: 'standalone',
    独立: 'standalone',
    独立号: 'standalone'
  };
  const pre = [];
  for (const t of tokens) {
    const v = String(t || '').trim();
    if (!v) continue;
    const low = v.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ROLE_WORDS, low)) {
      if (!rec.roleRaw) rec.roleRaw = ROLE_WORDS[low];
      continue;
    }
    const gb = v.match(/^\[(.+)\]$/);
    if (gb) {
      if (!rec.groupKey) rec.groupKey = gb[1].trim();
      continue;
    }
    pre.push(t);
  }

  const norm = pre.map((t) => normalizeToken(t)).filter((t) => t !== '');
  const merged = mergeHostPort(mergeBase32Fragments(norm));

  const leftovers = [];

  // 先定位 email（分组的第一个邮箱为准），其余 token 按原顺序进 others
  let emailIdx = -1;
  for (let k = 0; k < merged.length; k++) {
    const tok = merged[k];
    if (!tok) continue;
    if (RE_EMAIL.test(tok) && !looksLikeProxy(tok)) {
      rec.email = tok.toLowerCase();
      emailIdx = k;
      break;
    }
  }
  const others = [];
  for (let k = 0; k < merged.length; k++) {
    if (k === emailIdx) continue;
    const tok = merged[k];
    if (tok) others.push(tok);
  }

  /*
   * token → 字段的判定顺序（真实数据驱动，别改回「先 totp」）：
   *  1) email 之后只有一个裸 base32（没有第二个候选）→ totp（无密码场景）
   *  2) 第一个候选默认 password：位置优先于形状。
   *     `RDW-I8pRtaM3X-Noii` 这种「长得像分组密钥」的密码就该落 password。
   *     例外只有 otpauth:// 与可识别代理串。
   *  3) 后面的 token 才按 base32 / 代理 / 剩余字段判
   *  4) 显式 key= 在函数末尾覆盖，永远最高
   */
  if (others.length === 1 && !/^otpauth:\/\//i.test(others[0]) && looksLikeTotp(others[0])) {
    rec.totp = normalizeTotpValue(others[0]);
  } else {
    for (let k = 0; k < others.length; k++) {
      const tok = others[k];
      // RT 形态无歧义（1//…），先于「第一位默认密码」——email----1//0x 两行式也要落对
      if (looksLikeRefreshToken(tok)) {
        if (!rec.refreshToken) rec.refreshToken = tok;
        continue;
      }
      if (k === 0) {
        if (/^otpauth:\/\//i.test(tok)) {
          rec.totp = normalizeTotpValue(tok);
          continue;
        }
        if (looksLikeProxy(tok)) {
          rec.proxy = tok;
          continue;
        }
        rec.password = tok;
        continue;
      }
      if (!rec.totp && looksLikeTotp(tok)) {
        rec.totp = normalizeTotpValue(tok);
        continue;
      }
      if (!rec.proxy && looksLikeProxy(tok)) {
        rec.proxy = tok;
        continue;
      }
      leftovers.push(tok);
    }
  }
  if (leftovers.length && !rec.password) rec.password = leftovers.shift();
  if (leftovers.length) rec.recovery = leftovers.shift();
  if (leftovers.length) rec.label = leftovers.join(' ');

  // 显式键值最高优先级
  if (fields.email) rec.email = String(fields.email).toLowerCase();
  if (fields.password) rec.password = fields.password;
  if (fields.totp) rec.totp = fields.totp;
  if (fields.refreshToken) rec.refreshToken = fields.refreshToken;
  if (fields.proxy) rec.proxy = fields.proxy;
  if (fields.recovery) rec.recovery = fields.recovery;
  if (fields.label) rec.label = fields.label;
  if (fields.role) rec.roleRaw = fields.role;
  if (fields.parentEmail) rec.parentEmail = String(fields.parentEmail).toLowerCase();
  if (fields.groupKey) rec.groupKey = String(fields.groupKey).trim();

  if (!rec.email) {
    // 兜底只在「摘掉键值之后的残余」里找信箱（<a@gmail.com> 这类包装），
    // 否则 角色=子 母号=a@gmail.com 这种只有关系没有账号的行会造出一个假账号
    const m = rest.match(/<?([^\s<>()[\]{}|,;:="]+@[^\s<>()[\]{}|,;:="]+\.[^\s<>()[\]{}|,;:="]+)>?/);
    if (!m) return { kind: 'error', reason: 'no_email', raw: trimmed, sep };
    rec.email = m[1].toLowerCase();
  }
  if (!RE_EMAIL.test(rec.email)) return { kind: 'error', reason: 'no_email', raw: trimmed, sep };

  return {
    kind: 'record',
    rec,
    depth,
    indented,
    sep,
    raw: trimmed,
    explicitRole: rec.roleRaw ? normRole(rec.roleRaw) : '',
    badRole: Boolean(rec.roleRaw) && !normRole(rec.roleRaw)
  };
}

/** 老板块兼容：单条记录或 null */
export function parseImportLine(line) {
  const d = parseLineDetailed(line);
  if (d.kind === 'header') {
    return { ...blank(), email: d.email, role: 'master', roleRaw: 'master', raw: d.raw, depth: 0, line: 0 };
  }
  if (d.kind !== 'record') return null;
  const role = d.explicitRole || (d.indented ? 'child' : 'standalone');
  return {
    ...d.rec,
    role,
    roleRaw: d.rec.roleRaw,
    depth: d.depth,
    line: 0
  };
}

/* ------------------------- 2.5.4 JSON ------------------------- */
const JSON_ALIASES = {
  email: ['email', 'mail', 'user', 'username', '账号', '帐号', '邮箱'],
  password: ['password', 'pass', 'passwd', 'pwd', '密码'],
  totp: ['totp', 'secret', 'twofa', '2fa', 'otp', '密钥'],
  refreshToken: ['refreshtoken', 'refresh_token', 'rtoken', 'agyrt', '刷新令牌'],
  proxy: ['proxy', 'proxyurl', 'proxyUrl', '代理', 'ip'],
  recovery: ['recovery', 'recover', 'backup', '辅助邮箱'],
  label: ['label', 'note', '备注', 'tag'],
  role: ['role', '角色'],
  parent: ['parent', 'parentemail', 'parentEmail', 'master', 'masterEmail', '母号', '父'],
  children: ['children', 'child', 'subs', 'members', '子号'],
  groupKey: ['group', 'groupKey', 'groupkey', '分组', '标签组']
};

function pick(o, names) {
  if (!o || typeof o !== 'object') return '';
  const low = new Map(Object.keys(o).map((k) => [k.toLowerCase(), k]));
  for (const n of names) {
    const k = low.get(String(n).toLowerCase());
    if (k !== undefined && o[k] != null && o[k] !== '') return o[k];
  }
  return '';
}

function jsonRecord(o, { depth = 0, parent = '' } = {}) {
  const email = String(pick(o, JSON_ALIASES.email) || '').trim().toLowerCase();
  const parentRaw = String(pick(o, JSON_ALIASES.parent) || parent || '').trim().toLowerCase();
  const roleRaw = String(pick(o, JSON_ALIASES.role) || '').trim();
  const role = normRole(roleRaw);
  return {
    email,
    password: String(pick(o, JSON_ALIASES.password) || ''),
    totp: String(pick(o, JSON_ALIASES.totp) || ''),
    refreshToken: String(pick(o, JSON_ALIASES.refreshToken) || ''),
    proxy: String(pick(o, JSON_ALIASES.proxy) || ''),
    recovery: String(pick(o, JSON_ALIASES.recovery) || ''),
    label: String(pick(o, JSON_ALIASES.label) || ''),
    roleRaw,
    role: role || (parentRaw ? 'child' : depth > 0 ? 'child' : 'standalone'),
    parentEmail: parentRaw,
    groupKey: String(pick(o, JSON_ALIASES.groupKey) || ''),
    depth,
    raw: '',
    line: 0,
    badRole: Boolean(roleRaw) && !role
  };
}

function flattenJson(j) {
  const out = [];
  const pushOne = (o, depth, parent) => {
    const rec = jsonRecord(o, { depth, parent });
    const kids = pick(o, JSON_ALIASES.children);
    const hasKids = Array.isArray(kids) && kids.length > 0;
    if (hasKids && rec.role !== 'child') rec.role = 'master';
    out.push(rec);
    if (hasKids) for (const k of kids) pushOne(k, depth + 1, rec.email);
  };

  if (Array.isArray(j)) {
    for (const item of j) pushOne(item, 0, '');
  } else if (j && Array.isArray(j.masters)) {
    for (const m of j.masters) {
      const rec = jsonRecord(m, { depth: 0, parent: '' });
      rec.role = 'master';
      out.push(rec);
      const kids = pick(m, JSON_ALIASES.children);
      if (Array.isArray(kids)) for (const k of kids) {
        const c = jsonRecord(k, { depth: 1, parent: rec.email });
        c.role = c.role === 'master' ? 'master' : 'child';
        out.push(c);
      }
    }
    if (Array.isArray(j.accounts)) for (const a of j.accounts) pushOne(a, 0, '');
  } else if (j && Array.isArray(j.accounts)) {
    for (const a of j.accounts) pushOne(a, 0, '');
  } else if (j && typeof j === 'object') {
    pushOne(j, 0, '');
  }
  out.forEach((r, i) => {
    r.line = i + 1;
  });
  return out;
}

/* ------------------------- 2.6 parseImportText ------------------------- */
function countMeta(records) {
  const meta = { masters: 0, children: 0, standalone: 0 };
  for (const r of records) {
    if (r.role === 'master') meta.masters++;
    else if (r.role === 'child') meta.children++;
    else meta.standalone++;
  }
  return meta;
}

/** 检测 母→子 的环（含自指），返回出问题的 email 集合 */
function findCycles(records) {
  const parentOf = new Map();
  for (const r of records) if (r.parentEmail) parentOf.set(r.email, r.parentEmail);
  const bad = new Set();
  for (const [email] of parentOf) {
    const seen = new Set([email]);
    let cur = parentOf.get(email);
    let guard = 0;
    while (cur && guard++ < 64) {
      if (seen.has(cur)) {
        bad.add(email);
        break;
      }
      seen.add(cur);
      cur = parentOf.get(cur);
    }
  }
  return bad;
}

/**
 * 全量文本解析。
 * @returns {{records:Array, errors:Array, meta:{masters:number,children:number,standalone:number}}}
 */
export function parseImportText(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const records = [];
  const errors = [];
  const meta = { masters: 0, children: 0, standalone: 0 };
  const trimmedAll = src.trim();
  if (!trimmedAll) return { records, errors, meta };

  const push = (rec, line, raw) => {
    records.push({
      line,
      raw: raw ?? rec.raw ?? '',
      email: rec.email,
      password: rec.password || '',
      totp: rec.totp || '',
      proxy: rec.proxy || '',
      recovery: rec.recovery || '',
      label: rec.label || '',
      role: rec.role,
      parentEmail: rec.parentEmail || '',
      depth: rec.depth || 0,
      ...(rec.groupKey ? { groupKey: rec.groupKey } : {})
    });
    return records[records.length - 1];
  };

  // 只有结构上像 JSON 才走 JSON 分支；`[a@gmail.com]` 是段头，不是 JSON
  const looksJson = /^\[\s*[{"\[]/.test(trimmedAll) || /^\{\s*["}]/.test(trimmedAll);
  if (looksJson) {
    let j;
    try {
      j = JSON.parse(trimmedAll);
    } catch (e) {
      errors.push({ line: 1, raw: trimmedAll.slice(0, 200), reason: 'bad_json', message: e.message });
      return { records, errors, meta };
    }
    for (const rec of flattenJson(j)) {
      if (rec.badRole) {
        errors.push({ line: rec.line, raw: `role=${rec.roleRaw}`, reason: 'bad_role' });
        continue;
      }
      if (!RE_EMAIL.test(rec.email)) {
        errors.push({ line: rec.line, raw: rec.email || '(json)', reason: 'no_email' });
        continue;
      }
      push(rec, rec.line, '');
    }
    return { records, errors, meta: countMeta(records) };
  }

  const lines = src.split('\n');

  /* --------------------- 分组状态机（2.5.1 重写） --------------------- *
   * currentMaster : 当前母号 email；null = 不在任何组里
   * groupOpened   : 组是否由「段头」或「组内顶格母号」开启
   * pendingFirst  : 段头刚被读到、还没吃到第一条记录行（中间允许空行/注释）
   *
   * 规则落点：
   *  R1 无段头 + 顶格            → standalone（老格式，行为不变）
   *  R2 段头 [x] / === x === / #master x → 开组
   *  R3 段头之后第一条记录行      → 无论缩进与否都是子号（pendingFirst）
   *  R4 组内顶格：显式 child / master 照办，其它 → 该行升格为新母号开新组
   *  R5 缩进行                    → 当前母号的子号；无母号 → orphan_child
   *  R6 #end                      → 清空组状态，回到 R1
   *  R7 显式 parent= / 母号=      → 最高优先级，压过 R3/R4/R5 的推断
   *  R8 JSON 形态不受影响（走上面的 flattenJson 分支）
   * ------------------------------------------------------------------ */
  let currentMaster = null;
  let groupOpened = false;
  let pendingFirst = false;
  let lastTop = -1; // records 下标：最近一条非子号记录（老格式「缩进跟上一行」兜底用）

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const rawLine = lines[i];
    const d = parseLineDetailed(rawLine);

    // 空行 / 注释不打断 pendingFirst（R3：中间允许空行/注释）
    if (d.kind === 'blank' || d.kind === 'comment') continue;
    if (d.kind === 'end') {
      // R6
      currentMaster = null;
      groupOpened = false;
      pendingFirst = false;
      lastTop = -1; // 组已显式收尾，之后再缩进就是孤儿
      continue;
    }
    if (d.kind === 'header') {
      // R2
      currentMaster = d.email;
      groupOpened = true;
      pendingFirst = true;
      push({ ...blank(), email: d.email, role: 'master', depth: 0, raw: d.raw, line: lineNo }, lineNo, d.raw);
      lastTop = records.length - 1;
      continue;
    }
    if (d.kind === 'error') {
      pendingFirst = false;
      errors.push({ line: lineNo, raw: d.raw, reason: d.reason });
      continue;
    }

    // record
    const rec = { ...d.rec };
    const wasFirstOfGroup = pendingFirst;
    pendingFirst = false;
    if (d.badRole) {
      errors.push({ line: lineNo, raw: d.raw, reason: 'bad_role' });
      continue;
    }

    const softIndent = isIndentedLine(rawLine); // 有任何前置空白/树形符就算「不顶格」
    // d.indented 是硬缩进（2 空格 / 1 tab / 树形符）。老数据常用 1 个空格缩进，
    // 那种行只有在组内才算子号；没有组时保持老行为（standalone），不能变孤儿。

    // 角色推断：显式 role（R7 同级最高）> 显式 parent（R7）> 硬缩进（R5）
    //        > 段头首条（R3）> 组内软缩进（老数据兼容）> 组内顶格（R4）> 独立（R1）
    let role = d.explicitRole;
    if (!role) {
      if (rec.parentEmail) role = 'child';
      else if (d.indented) role = 'child';
      else if (groupOpened && wasFirstOfGroup) role = 'child';
      else if (groupOpened && softIndent) role = 'child';
      else if (groupOpened) role = 'master';
      else role = 'standalone';
    }
    rec.role = role;
    rec.depth = role === 'child' ? Math.max(1, d.depth) : 0;

    if (role === 'child') {
      let parent = rec.parentEmail; // R7
      if (!parent && groupOpened && currentMaster) parent = currentMaster; // R3 / R5
      if (!parent && lastTop >= 0 && records[lastTop]?.email !== rec.email) {
        parent = records[lastTop].email;
        // 老格式兜底：紧跟上一行当母号，把这条母号行升级成 master
        if (records[lastTop].role !== 'master') records[lastTop].role = 'master';
      }
      if (!parent) {
        errors.push({ line: lineNo, raw: d.raw, reason: 'orphan_child' });
        continue;
      }
      if (parent === rec.email) {
        errors.push({ line: lineNo, raw: d.raw, reason: 'cycle' });
        continue;
      }
      // 母号格式非法：解析层保持宽容（记录留着），由 importAccounts 报 unknown_parent
      rec.parentEmail = parent;
      rec.depth = Math.max(1, rec.depth);
    } else {
      rec.parentEmail = '';
    }

    push(rec, lineNo, d.raw);
    if (rec.role === 'master') {
      // R4：顶格行升格成新母号，从这个位置起后续缩进都归它
      currentMaster = rec.email;
      groupOpened = true;
      pendingFirst = false;
    }
    if (rec.role !== 'child') lastTop = records.length - 1;
  }

  // 环检测 + 母号不能是别人的子号
  const cyc = findCycles(records);
  if (cyc.size) {
    for (let i = records.length - 1; i >= 0; i--) {
      if (cyc.has(records[i].email)) {
        errors.push({ line: records[i].line, raw: records[i].raw, reason: 'cycle' });
        records.splice(i, 1);
      }
    }
  }
  const childEmails = new Set(records.filter((r) => r.parentEmail).map((r) => r.email));
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (r.parentEmail && childEmails.has(r.parentEmail)) {
      errors.push({ line: r.line, raw: r.raw, reason: 'parent_is_child' });
      records.splice(i, 1);
    }
  }

  errors.sort((a, b) => a.line - b.line);
  records.sort((a, b) => a.line - b.line);
  return { records, errors, meta: countMeta(records) };
}

/* ------------------------------------------------------------------ *
 * 账号写入
 * ------------------------------------------------------------------ */
function makeAccount(seed = {}, defaults = {}) {
  const now = Date.now();
  const email = String(seed.email || '').toLowerCase();
  const id = seed.id || idForEmail(email);
  // 行内显式角色优先；没写就用导入弹窗里的「默认角色」兜底
  const roleFromSeed = ROLES.includes(seed.role) && seed.role !== 'standalone' ? seed.role : '';
  let role = roleFromSeed || (ROLES.includes(defaults.role) ? defaults.role : '') || (ROLES.includes(seed.role) ? seed.role : 'standalone');
  // 默认母号指向自己那一行：它本来就是母号，不能被「默认角色=子号」套上，
  // 否则 parentId 会指回自己形成自环（实测过：p1 变成自己的子号）。
  const defParent = defaults.parentEmail ? String(defaults.parentEmail).toLowerCase() : '';
  const isDefaultParentSelf = Boolean(defParent) && defParent === email;
  if (isDefaultParentSelf) role = 'master';
  const cap = Number(seed.capacity);
  /* parentId 不变量：恒等于 idForEmail(parentEmail)（id 本身就是邮箱的哈希）。
     之前 parentId 在 outcome 循环里只看行内 parentEmail 推导，defaults 驱动的归属
     （导入弹窗选择器）会得到 parentId 为空的 child —— 树形视图按 parentId 分组直接失踪。
     统一在这里从最终 parentEmail 推导，消灭整类不一致。 */
  const finalParentEmail =
    role !== 'child' || isDefaultParentSelf
      ? ''
      : seed.parentEmail
        ? String(seed.parentEmail).toLowerCase()
        : defaults.parentEmail
          ? String(defaults.parentEmail).toLowerCase()
          : '';
  const refreshToken = String(seed.refreshToken || defaults.refreshToken || '').trim();
  const acc = {
    id,
    email,
    password: seed.password || defaults.password || '',
    totp: seed.totp || defaults.totp || '',
    recovery: seed.recovery || defaults.recovery || '',
    proxy: seed.proxy || defaults.proxy || '',
    label: seed.label || defaults.label || '',
    tags: [],
    fpSeed: fpSeedFor(email),
    locale: '',
    timezone: '',
    proxyInfo: null,
    proxyCountry: '',
    status: 'pending',
    statusDetail: '',
    statusAt: now,
    lastLoginAt: 0,
    lastCheckAt: 0,
    stats: { loginOk: 0, loginFail: 0, familySent: 0, paymentsClosed: 0 },
    history: [],
    role,
    parentId: finalParentEmail ? idForEmail(finalParentEmail) : '',
    parentEmail: finalParentEmail,
    capacity: Number.isFinite(cap) && cap > 0 ? cap : defaultCapacity(),
    inviteState: INVITE_STATES.includes(seed.inviteState) ? seed.inviteState : 'none',
    groupKey: seed.groupKey || defaults.groupKey || '',
    createdAt: now,
    updatedAt: now
  };
  /* 导入人（2026-12-14 用户裁决）：谁导入的号就记到谁的登录账号名下——
     母号、子号两条导入路径都记，不同管理员各记各的。只记首次，重导/补资料不覆盖。
     空串 = 系统自动建的号（母号被引用自动建号、容器同步自动建档），不计入任何人。 */
  if (seed.importedBy) {
    acc.importedBy = String(seed.importedBy);
    acc.importedAt = now;
  }
  // RT 落 agy 而非顶层字段——与 patchAccount 的 {agy:{refreshToken}} 同构
  if (refreshToken) acc.agy = { refreshToken, authorizedAt: now, state: 'unknown' };
  return acc;
}

const FILL_KEYS = ['password', 'totp', 'proxy', 'recovery', 'label', 'groupKey'];

function emptyPasswordWarn(acc) {
  return !acc.password;
}

/**
 * 批量导入（极度容错）。
 * @param {string} text
 * @param {object} defaults 默认密码/代理等
 * @param {{dryRun?:boolean, mastersOnly?:boolean, importedBy?:string}} opts
 *   importedBy = 执行导入的登录账号 id（2026-12-14 用户裁决），只记首次、不覆盖；
 *   空串（默认）= 系统自动建档。
 */
export async function importAccounts(text, defaults = {}, opts = {}) {
  const dryRun = Boolean(opts && opts.dryRun);
  /* importedBy（2026-12-14 用户裁决）：导入人 = 执行导入的登录账号 id。
     母号/子号两条导入路径都要记——不同管理员各记各的，账号页可按导入人筛。
     系统自动建档（容器同步、被引用自动建母号）不传，留空 = 非人导。 */
  const importedBy = String((opts && opts.importedBy) || '').slice(0, 64);
  /* mastersOnly：外层母号列表导入专用。钻取层级纪律——外层只许产母号，
     行内结构里的子号行（缩进/段属/parentEmail）一律跳过并明示，
     子号必须进对应母号的子号页导入（2026-12-03 用户裁决） */
  const mastersOnly = Boolean(opts && opts.mastersOnly);
  if (mastersOnly) defaults = { ...defaults, role: 'master', parentEmail: '' };
  const cap = defaultCapacity();
  const parsed = parseImportText(text);

  const result = {
    added: 0,
    updated: 0,
    skipped: 0,
    dryRun,
    conflicts: [],
    errors: [...parsed.errors],
    warnings: [],
    groups: [],
    items: []
  };
  if (!String(text ?? '').trim()) return result;

  const warn = (line, email, code, message) => result.warnings.push({ line, email, code, message });

  await lock(async () => {
    const base = dryRun ? loadDb({ persistMigration: false }) : db();
    const work = structuredClone(base);
    const preExisting = new Set(Object.keys(base.accounts));

    /* ---- 去重 / 合并同一 email 的多条记录 ---- */
    const merged = [];
    const byEmail = new Map();
    for (const r of parsed.records) {
      const prev = byEmail.get(r.email);
      if (!prev) {
        byEmail.set(r.email, r);
        merged.push(r);
        continue;
      }
      for (const k of FILL_KEYS) if (!prev[k] && r[k]) prev[k] = r[k];
      if (!prev.refreshToken && r.refreshToken) prev.refreshToken = r.refreshToken;
      if (r.role === 'master' && prev.role !== 'master') {
        prev.role = 'master';
        prev.parentEmail = '';
      } else if (prev.role !== 'master' && !prev.parentEmail && r.parentEmail) {
        prev.parentEmail = r.parentEmail;
      }
      if (r.role === 'child' || prev.role === 'child') {
        warn(r.line, r.email, 'duplicate_child', '重复出现的账号，已合并字段');
      }
    }

    /* mastersOnly：行内结构子号（显式 child / 带 parentEmail 且非显式 master）标死跳过 */
    if (mastersOnly) {
      for (const r of merged) {
        if (r.dead) continue;
        if (r.role === 'child' || (r.parentEmail && r.role !== 'master')) {
          r.dead = 'masters_only';
          warn(r.line, r.email, 'masters_only', '外层导入只收母号——该行按结构是子号已跳过，请进对应母号的子号页导入');
        }
      }
    }

    /* ---- 第一遍：建索引，解析 parentEmail（先收全部记录） ---- */
    const byEmailIdx = new Map(merged.map((r) => [r.email, r]));
    for (const r of merged) {
      if (!r.parentEmail) continue;
      if (r.parentEmail === r.email) {
        result.errors.push({ line: r.line, raw: r.raw, reason: 'cycle' });
        r.dead = 'cycle';
        continue;
      }
      if (!RE_EMAIL.test(r.parentEmail)) {
        result.errors.push({ line: r.line, raw: r.raw, reason: 'unknown_parent' });
        warn(r.line, r.email, 'unknown_parent', `母号格式无效：${r.parentEmail}`);
        r.dead = 'unknown_parent';
        continue;
      }
      const p = byEmailIdx.get(r.parentEmail);
      if (p && p.role === 'child') {
        result.errors.push({ line: r.line, raw: r.raw, reason: 'parent_is_child' });
        r.dead = 'parent_is_child';
        continue;
      }
      if (p && p.role !== 'master') p.role = 'master'; // 被引用即母号
    }

    /* ---- 母号不存在但被引用 → 自动建号 ---- */
    const autoMasters = [];
    const autoSeen = new Set();
    for (const r of merged) {
      if (!r.parentEmail || r.dead) continue;
      const pid = idForEmail(r.parentEmail);
      const known = byEmailIdx.has(r.parentEmail) || work.accounts[pid] || preExisting.has(pid);
      if (known || autoSeen.has(r.parentEmail)) continue;
      autoSeen.add(r.parentEmail);
      autoMasters.push({ email: r.parentEmail, line: r.line });
    }
    for (const am of autoMasters) {
      const id = idForEmail(am.email);
      if (work.accounts[id]) continue;
      work.accounts[id] = makeAccount({ email: am.email, role: 'master', capacity: cap, importedBy }, {});
      result.items.push({ line: am.line, email: am.email, role: 'master', parentEmail: '', action: 'added' });
      result.added++;
    }

    /* ---- 处理顺序：母号 → 子号 → 独立号（支持母号写在子号之后） ---- */
    const order = [
      ...merged.filter((r) => r.role === 'master'),
      ...merged.filter((r) => r.role === 'child'),
      ...merged.filter((r) => r.role !== 'master' && r.role !== 'child')
    ];

    const outcome = new Map();
    for (const r of order) {
      if (r.dead) {
        if (r.dead === 'masters_only') {
          outcome.set(r.email, 'skipped');
          result.skipped++;
        } else {
          outcome.set(r.email, 'error');
        }
        continue;
      }
      const id = idForEmail(r.email);
      /* 有效角色/归属：行内显式（master/child）> 导入选择器 defaults > 行内 standalone。
         之前整条链路只看行内 r.parentEmail，选择器驱动（flat 列表 + 全部子号 + 指定母号）
         在 parentId 推导 / 冲突检测 / 存量更新 / 自动建母号 / 母号升级 五个环节全部漏判。
         在这里统一算一次，下游全部用 eff*。 */
      const effRole =
        (ROLES.includes(r.role) && r.role !== 'standalone' ? r.role : '') ||
        (ROLES.includes(defaults.role) ? defaults.role : '') ||
        (ROLES.includes(r.role) ? r.role : 'standalone');
      const effParentEmail =
        effRole === 'child' ? (r.parentEmail || String(defaults.parentEmail || '').toLowerCase()) : '';
      const effParentId = effParentEmail ? idForEmail(effParentEmail) : '';
      const parentId = effParentId;
      const existing = work.accounts[id];
      const now = Date.now();

      // 母号不能是别人的子号
      if (!effParentEmail && existing) {
        const hasKids = Object.values(work.accounts).some((a) => a.parentId === id);
        if (hasKids && existing.role === 'child') {
          result.conflicts.push({
            line: r.line,
            email: r.email,
            reason: 'has_children',
            existingParent: existing.parentEmail || existing.parentId
          });
          outcome.set(r.email, 'conflict');
          continue;
        }
      }
      // 子号已属于另一个母号 → 冲突，不覆盖不改库
      if (effParentEmail && existing && existing.parentId && existing.parentId !== parentId) {
        result.conflicts.push({
          line: r.line,
          email: r.email,
          reason: 'already_child',
          existingParent: existing.parentEmail || existing.parentId
        });
        outcome.set(r.email, 'conflict');
        continue;
      }
      if (r.parentEmail && existing) {
        // 防环：沿 parentId 向上走，撞到自己就是环
        let cur = work.accounts[parentId];
        let guard = 0;
        let cyclic = false;
        while (cur && guard++ < 64) {
          if (cur.id === id) {
            cyclic = true;
            break;
          }
          cur = cur.parentId ? work.accounts[cur.parentId] : null;
        }
        if (cyclic) {
          result.errors.push({ line: r.line, raw: r.raw, reason: 'cycle' });
          outcome.set(r.email, 'error');
          continue;
        }
      }
      // 母号已被引用却要变 child → 冲突
      if (effParentEmail && existing) {
        const hasKids = Object.values(work.accounts).some((a) => a.parentId === id);
        if (hasKids) {
          result.conflicts.push({
            line: r.line,
            email: r.email,
            reason: 'has_children',
            existingParent: existing.parentEmail || existing.parentId
          });
          outcome.set(r.email, 'conflict');
          continue;
        }
      }

      if (existing) {
        let changed = false;
        /* 重新导入已软删的号 = 复活信号（2026-12-14）：不然「导了却不出现」
           是最难排查的困惑——deleted 记录仍占着 email 位，不清标记永远隐身。 */
        if (existing.deleted) {
          existing.deleted = false;
          existing.deletedAt = 0;
          changed = true;
        }
        /* 重新导入已标外部的号 = 拉回系统（同 deleted 复活语义） */
        if (existing.external) {
          existing.external = false;
          existing.externalAt = 0;
          existing.externalBy = '';
          changed = true;
        }
        for (const k of FILL_KEYS) {
          const v = String(r[k] || defaults[k] || '').trim();
          if (v && !existing[k]) {
            existing[k] = v;
            changed = true;
          }
        }
        // RT 是嵌套字段（agy.refreshToken），不进 FILL_KEYS 顶层循环——只填空位不覆盖
        const fillRt = String(r.refreshToken || defaults.refreshToken || '').trim();
        if (fillRt && !existing.agy?.refreshToken) {
          existing.agy = { ...(existing.agy || {}), refreshToken: fillRt, authorizedAt: existing.agy?.authorizedAt || now };
          changed = true;
        }
        // 角色/关系字段：只在空位补，不动已有绑定
        if (r.role === 'master' && existing.role !== 'master') {
          existing.role = 'master';
          existing.parentId = '';
          existing.parentEmail = '';
          changed = true;
        } else if (effParentEmail && !existing.parentId) {
          existing.parentId = effParentId;
          existing.parentEmail = effParentEmail;
          existing.role = 'child';
          changed = true;
        } else if (!effParentEmail && !existing.parentId && existing.role !== 'master') {
          // 独立号：已有 master 的保持 master
          if (existing.role !== 'standalone') {
            existing.role = 'standalone';
            changed = true;
          }
        }
        if (applyAccountDefaults(existing, cap)) changed = true;
        if (changed) {
          existing.updatedAt = now;
          result.updated++;
          outcome.set(r.email, 'updated');
        } else {
          result.skipped++;
          outcome.set(r.email, 'skipped');
        }
        if (emptyPasswordWarn(existing)) {
          warn(r.line, r.email, 'empty_password', '该账号没有密码');
        }
        continue;
      }

      const acc = makeAccount(
        {
          email: r.email,
          password: r.password,
          totp: r.totp,
          refreshToken: r.refreshToken,
          proxy: r.proxy,
          recovery: r.recovery,
          label: r.label,
          groupKey: r.groupKey || '',
          role: effRole,
          parentId: effParentId,
          parentEmail: effParentEmail,
          capacity: cap,
          importedBy
        },
        defaults
      );
      work.accounts[id] = acc;
      result.added++;
      outcome.set(r.email, 'added');
      if (emptyPasswordWarn(acc)) {
        warn(r.line, r.email, 'empty_password', '该账号没有密码');
      }
    }

    /* ---- defaults 驱动的归属兜底：行内没有 parentEmail 痕迹时，
       前面的「母号不存在自动建号」看不见这条引用，以落库结果为准补建 ---- */
    const autoSeen2 = new Set();
    for (const r of merged) {
      const accFinal = work.accounts[idForEmail(r.email)];
      if (!accFinal?.parentEmail) continue;
      const pid = idForEmail(accFinal.parentEmail);
      if (work.accounts[pid] || autoSeen2.has(pid)) continue;
      autoSeen2.add(pid);
      work.accounts[pid] = makeAccount({ email: accFinal.parentEmail, role: 'master', capacity: cap, importedBy }, {});
      result.items.push({ line: r.line, email: accFinal.parentEmail, role: 'master', parentEmail: '', action: 'added' });
      result.added++;
    }

    /* ---- items（按原始行序） ---- */
    for (const r of merged) {
      const action = outcome.get(r.email) || 'skipped';
      const acc = work.accounts[idForEmail(r.email)];
      result.items.push({
        line: r.line,
        email: r.email,
        role: acc?.role || r.role,
        parentEmail: acc?.parentEmail || r.parentEmail || '',
        action
      });
    }

    /* ---- 分组 / 容量 ---- */
    const masterEmails = new Set();
    for (const am of autoMasters) masterEmails.add(am.email);
    for (const r of merged) {
      if (r.parentEmail && !r.dead) masterEmails.add(r.parentEmail);
      if (r.role === 'master' && !r.dead) masterEmails.add(r.email);
      /* defaults（选择器=母号）驱动的母号在行文本上同样是 standalone 形状，
         得以落库结果为准补进 masterEmails，否则预览 groups 空、母号容量信息缺失 */
      if (!r.dead) {
        const accFinal2 = work.accounts[idForEmail(r.email)];
        if (accFinal2?.role === 'master') masterEmails.add(accFinal2.email);
      }
      /* 选择器驱动（defaults.parentEmail）的归属在行文本上没有痕迹，
         但 makeAccount 已把它写进了 acc.parentEmail —— 以落库结果为准再补一遍，
         否则「导入为子号 + 指定母号」时母号永远升不上 master（实测 standalone 带子号） */
      const accFinal = work.accounts[idForEmail(r.email)];
      if (accFinal?.parentEmail && outcome.get(r.email) !== 'conflict') masterEmails.add(accFinal.parentEmail);
    }
    for (const email of masterEmails) {
      const mid = idForEmail(email);
      const m = work.accounts[mid];
      if (!m) continue;
      m.role = 'master';
      if (!(Number.isFinite(m.capacity) && m.capacity > 0)) m.capacity = cap;
      const kidsAcc = Object.values(work.accounts).filter((a) => a.parentId === mid);
      const mcap = Number.isFinite(m.capacity) && m.capacity > 0 ? m.capacity : cap;
      const used = kidsAcc.length;
      const over = used > mcap;
      result.groups.push({
        master: { email: m.email, id: mid, isNew: !preExisting.has(mid) },
        children: kidsAcc.map((a) => ({ email: a.email, id: a.id, isNew: !preExisting.has(a.id) })),
        slots: { used, capacity: mcap, free: Math.max(0, mcap - used) },
        overCapacity: over
      });
      if (over) {
        warn(
          0,
          m.email,
          'over_capacity',
          `母号 ${m.email} 已有 ${used} 个子号，超过容量 ${mcap}`
        );
      }
    }

    if (!dryRun) {
      work.seq = (Number(work.seq) || 0) + 1;
      work.version = DB_VERSION;
      persist(work);
    }
  });

  if (!dryRun) {
    logger.ok(
      `导入完成：新增 ${result.added} / 更新 ${result.updated} / 跳过 ${result.skipped}` +
        ` / 冲突 ${result.conflicts.length} / 错误 ${result.errors.length}`
    );
    bus.emit('accounts', listAccounts());
  }
  return result;
}

/* ------------------------------------------------------------------ *
 * 查询
 * ------------------------------------------------------------------ */
export function listAccounts(filter = {}) {
  const d = db();
  let arr = Object.values(d.accounts);
  /* 软删默认隐身（2026-12-14 用户裁决）：deleted 标记的账号对列表/批量/自动分配
     一律不可见不参选，记录留在库里供 getAccount(id) 找回/恢复。 */
  if (!filter.includeDeleted) arr = arr.filter((a) => !a.deleted);
  /* 外部使用（2026-12-14 用户裁决）：导出交付的号标 external 从系统视野抽走——
     不进列表/不参与批量、母号拉子号、自动分配、巡检清理；记录留库，专属视图可拉回。 */
  if (filter.onlyExternal) arr = arr.filter((a) => a.external && !a.deleted);
  else if (!filter.includeExternal) arr = arr.filter((a) => !a.external);
  if (filter.status) {
    const set = new Set(String(filter.status).split(','));
    // 伪状态（不是 acc.status 字段值）：按关联字段过滤，先摘出再走普通状态匹配
    const agyBanned = set.delete('agy_banned');
    const agyClean = set.delete('agy_clean');
    const agyUnchecked = set.delete('agy_unchecked');
    const agyUnauthorized = set.delete('agy_unauthorized');
    if (set.size) arr = arr.filter((a) => set.has(a.status));
    if (agyBanned) arr = arr.filter((a) => a.agy?.state === 'banned');
    if (agyClean) arr = arr.filter((a) => a.agy?.state === 'clean');
    /* 掉授权 = refresh 返回 invalid_grant 打上的标记（凭证失效，需重跑授权） */
    if (agyUnauthorized) arr = arr.filter((a) => a.agy?.state === 'unauthorized');
    if (agyUnchecked) arr = arr.filter((a) => !['banned', 'clean'].includes(a.agy?.state));
  }
  if (filter.q) {
    const q = String(filter.q).toLowerCase();
    arr = arr.filter(
      (a) =>
        a.email.includes(q) ||
        (a.label || '').toLowerCase().includes(q) ||
        (a.proxy || '').includes(q) ||
        (a.parentEmail || '').toLowerCase().includes(q)
    );
  }
  if (filter.ids) {
    const set = new Set(filter.ids);
    arr = arr.filter((a) => set.has(a.id));
  }
  if (filter.role) {
    const set = new Set(String(filter.role).split(','));
    arr = arr.filter((a) => set.has(a.role));
  }
  if (filter.parentId !== undefined && filter.parentId !== null && filter.parentId !== '') {
    arr = arr.filter((a) => a.parentId === filter.parentId);
  }
  /* 导入人过滤（2026-12-14）：按执行导入的登录账号筛；'none' = 系统自动建档（无人导入） */
  if (filter.importedBy) {
    const want = String(filter.importedBy);
    arr = arr.filter((a) => (want === 'none' ? !a.importedBy : a.importedBy === want));
  }
  return arr.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function getAccount(id) {
  return db().accounts[id] || null;
}

export function stats() {
  const d = db();
  const arr = Object.values(d.accounts).filter((a) => !a.deleted && !a.external);
  const byStatus = {};
  for (const a of arr) byStatus[a.status] = (byStatus[a.status] || 0) + 1;
  const kids = new Map();
  for (const a of arr) if (a.parentId) kids.set(a.parentId, (kids.get(a.parentId) || 0) + 1);
  const masters = arr.filter((a) => a.role === 'master');
  const overCapacity = masters.filter((m) => {
    const cap = Number.isFinite(m.capacity) && m.capacity > 0 ? m.capacity : defaultCapacity();
    return (kids.get(m.id) || 0) > cap;
  }).length;
  return {
    total: arr.length,
    masters: masters.length,
    children: arr.filter((a) => a.role === 'child').length,
    standalone: arr.filter((a) => a.role === 'standalone' || !ROLES.includes(a.role)).length,
    overCapacity,
    byStatus,
    withProxy: arr.filter((a) => a.proxy).length,
    loggedIn: arr.filter((a) => a.status === 'logged_in').length,
    familySent: arr.reduce((n, a) => n + (a.stats?.familySent || 0), 0),
    paymentsClosed: arr.reduce((n, a) => n + (a.stats?.paymentsClosed || 0), 0)
  };
}

/* ------------------------------------------------------------------ *
 * 写
 * ------------------------------------------------------------------ */
export async function patchAccount(id, patch) {
  let out = null;
  await lock(async () => {
    const d = db();
    const acc = d.accounts[id];
    if (!acc) return;
    Object.assign(acc, patch, { updatedAt: Date.now() });
    applyAccountDefaults(acc);
    persist(d);
    out = acc;
  });
  if (out) bus.emit('account', out);
  return out;
}

export async function setStatus(id, status, detail = '') {
  /* 状态白名单：从 STATUS 表派生（不硬编码），新增状态自动生效。
     校验必须在 patchAccount 之前完成——抛错时不触发任何写盘，
     库里原状态保持不变。用 hasOwnProperty 判定，顺带挡掉
     '__proto__' / 'constructor' 这类原型链上的假成员。 */
  const key = String(status || '').trim();
  if (!Object.prototype.hasOwnProperty.call(STATUS, key)) {
    throw new Error(`未知状态: ${key}（允许: ${Object.keys(STATUS).join(', ')}）`);
  }
  const acc = await patchAccount(id, { status: key, statusDetail: detail, statusAt: Date.now() });
  if (acc) bus.emit('status', { id, status: key, detail });
  return acc;
}

export async function addHistory(id, entry) {
  let out = null;
  await lock(async () => {
    const d = db();
    const acc = d.accounts[id];
    if (!acc) return;
    acc.history = [].concat(acc.history || [], [{ ts: Date.now(), ...entry }]).slice(-60);
    acc.updatedAt = Date.now();
    persist(d);
    out = acc;
  });
  if (out) bus.emit('account', out);
  return out;
}

export async function bumpStat(id, key, delta = 1) {
  await lock(async () => {
    const d = db();
    const acc = d.accounts[id];
    if (!acc) return;
    acc.stats = acc.stats || {};
    acc.stats[key] = (acc.stats[key] || 0) + delta;
    acc.updatedAt = Date.now();
    persist(d);
  });
}

/* ------------------------------------------------------------------ *
 * 扫码台身份统计（2026-12-12）：按操作员身份记录「完成」的扫码。
 * 扫码会话按对应复核结果记账，manual_confirmed 仍在等待复核。
 * 归属：认领者（qr-claim 写入 shell.scanOwner），人工确认可覆盖。访客令牌也算一个身份。
 *
 * 全量明细（2026-12-14）：复核的每种结局都入账——result=
 * confirmed(复核通过·计数) / rejected(扫了但 Verify 门仍在·换码) / failed(终局失败)
 * / aborted(人工终止)。log 带 detail/refresh/via，扫码台据此回放「谁扫了哪张码、判了什么」。
 * counts 仍只记 confirmed——徽章数字=真解锁数。
 * ------------------------------------------------------------------ */
export async function recordQrScan(owner, { accountId = '', email = '', result = 'confirmed', detail = '', refresh = 0, via = '' } = {}) {
  const who = String(owner || '').slice(0, 64) || '未认领';
  let out = null;
  await lock(async () => {
    const d = db();
    d.qrStats = d.qrStats || { counts: {}, log: [] };
    d.qrStats.counts = d.qrStats.counts || {};
    d.qrStats.log = Array.isArray(d.qrStats.log) ? d.qrStats.log : [];
    if (result === 'confirmed') {
      d.qrStats.counts[who] = (d.qrStats.counts[who] || 0) + 1;
      bumpDailyScan(d, who, Date.now());
    }
    d.qrStats.log.push({
      owner: who, accountId, email, at: Date.now(),
      result: String(result || 'confirmed'),
      detail: String(detail || '').slice(0, 200),
      refresh: Number(refresh || 0),
      via: String(via || '').slice(0, 40)
    });
    if (d.qrStats.log.length > 300) d.qrStats.log = d.qrStats.log.slice(-300);
    persist(d);
    out = { owner: who, count: d.qrStats.counts[who] || 0 };
  });
  return out;
}

// 旧版本曾仅凭关页就写入成功。保留原账和早期有独立复核的记录，仅修正读侧。
function closeOnlyCredit(s) {
  return s.status === 'confirmed' && s.via === 'scan_closed' &&
    s.detail?.includes('验证页完成跳转（解锁流程走完）');
}

function discountCloseOnly(counts, sessions) {
  for (const entry of sessions) {
    if (!closeOnlyCredit(entry)) continue;
    const key = entry.owner || '未认领';
    counts[key] = Math.max(0, (counts[key] || 0) - 1);
  }
}

export function qrStatsSnapshot() {
  const d = db();
  const s = d.qrStats || {};
  const counts = { ...(s.counts || {}) };
  discountCloseOnly(counts, d.qrSessions || []);
  return { counts, log: [...(s.log || [])].slice(-50) };
}

/* ---------------- 渠道（channels，2026-12-14 新增） ----------------
 * 渠道 = 扫码外协方。每渠道一条系统生成的随机 key（32 位十六进制、不含特殊字符），
 * 操作员在扫码台用「渠道 key」认领二维码（/qrc/<key> 直达）；扫码统计按 key 累计。
 *
 * 存储同库同锁，但**不进迁移**（懒初始化）：老库/测试夹具一读就触发迁移落盘会
 * 踩「dryRun 不写库」契约——与 qrStats 同一教训（2026-12-12 实证）。
 * 计数不另存：直接由 qrSessions（扫码会话明细）按 owner=渠道 key 聚合，
 * 避免两套账本对不上。
 *
 * key 用十六进制而非 base64：① 满足「不含特殊字符」② /qrc/<key> 的路径正则
 * 只放行 [a-z0-9-]，大写 base64 打不开直达链接。
 *
 * 长度 32 位（16 字节随机，2026-12-14 用户裁决「太长了，减一半」）：
 * 128 位熵对渠道口令绰绰有余；旧库里的 64 位 key 继续有效（见 RE_CHANNEL_KEY）。 */
const RE_CHANNEL_KEY = /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/;
/** 新生成的 key 长度（hex 位数）。旧 key 可能是 64 位，判定用上面的正则 */
export const CHANNEL_KEY_LEN = 32;

/** 渠道 key：16 字节强随机 → 32 位小写十六进制 */
export function makeChannelKey() {
  return crypto.randomBytes(16).toString('hex');
}

/** 渠道 key 是否合法。注意：合法 ≠ 新生成的长度——历史 64 位 key 仍放行。 */
export function isValidChannelKey(key) {
  return RE_CHANNEL_KEY.test(String(key || ''));
}

function channelsMap(d) {
  d.channels = d.channels && typeof d.channels === 'object' && !Array.isArray(d.channels) ? d.channels : {};
  return d.channels;
}

function channelOut(c) {
  return {
    key: c.key,
    note: c.note || '',
    createdAt: Number(c.createdAt || 0),
    updatedAt: Number(c.updatedAt || 0)
  };
}

/** 渠道列表（按创建时间正序）+ 各渠道的扫码统计（查询时由 qrSessions 实时聚合） */
export function listChannels() {
  const d = db();
  const cs = Object.values(channelsMap(d)).map(channelOut);
  cs.sort((a, b) => a.createdAt - b.createdAt || a.key.localeCompare(b.key));
  const stat = channelStatsOf(d);
  return cs.map((c) => {
    const legacy = stat[c.key] || { total: 0, today: 0, lastAt: 0, accounts: 0 };
    return { ...c, total: legacy.total, today: legacy.today, lastAt: legacy.lastAt, accounts: legacy.accounts };
  });
}

/** 渠道服务列表（面向渠道页/账号页统一口径）。
 *  渠道 = role=channel 的系统账号；统计来自 channelStatsOf（按账号 id 聚合）。
 *  legacy db.channels 键已作废，不出现在此列表。 */
export function listChannelUsers() {
  const d = db();
  const stat = channelStatsOf(d);
  const out = Object.values(usersMap(d))
    .filter((u) => u.role === 'channel')
    .map((u) => ({ ...userOut(u), ...(stat[u.id] || { total: 0, today: 0, lastAt: 0, accounts: 0 }) }));
  out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return out;
}

/** 单渠道（含统计）；不存在返回 null */
export function getChannel(key) {
  const d = db();
  const c = channelsMap(d)[String(key || '')];
  if (!c) return null;
  return { ...channelOut(c), ...(channelStatsOf(d)[c.key] || { total: 0, today: 0, lastAt: 0, accounts: 0 }) };
}

export async function createChannel({ note = '', key = '' } = {}) {
  let out = null;
  let error = '';
  await lock(async () => {
    const d = db();
    const m = channelsMap(d);
    let k = String(key || '').trim();
    if (k && (!isValidChannelKey(k) || m[k])) {
      error = m[k] ? '渠道 key 已存在' : '渠道 key 格式不合法';
      return;
    }
    if (!k) {
      do { k = makeChannelKey(); } while (m[k]);
    }
    const now = Date.now();
    m[k] = { key: k, note: String(note || '').slice(0, 200), createdAt: now, updatedAt: now };
    persist(d);
    out = channelOut(m[k]);
  });
  return { channel: out, error };
}

/** 改备注（唯一可改字段）；返回更新后的渠道或 null（不存在） */
export async function updateChannelNote(key, note) {
  let out = null;
  await lock(async () => {
    const d = db();
    const m = channelsMap(d);
    const c = m[String(key || '')];
    if (!c) return;
    c.note = String(note == null ? '' : note).slice(0, 200);
    c.updatedAt = Date.now();
    persist(d);
    out = channelOut(c);
  });
  return out;
}

export async function removeChannel(key) {
  let removed = false;
  await lock(async () => {
    const d = db();
    const m = channelsMap(d);
    const k = String(key || '');
    if (!m[k]) return;
    delete m[k];
    /* 删渠道 → 名下账号解绑回公共池（不留孤儿 channelId——
       否则账号既不在任何渠道统计里，又因「已绑定别的渠道」从所有渠道页消失）。 */
    for (const acc of Object.values(d.accounts || {})) {
      if (String(acc?.channelId || '') === k) {
        acc.channelId = '';
        acc.channelBoundAt = 0;
        acc.updatedAt = Date.now();
      }
    }
    persist(d);
    removed = true;
  });
  return removed;
}

/** 所有渠道 key（扫码台身份预设用；含未登记的历史 owner 不算） */
export function channelKeys() {
  return Object.keys(channelsMap(db()));
}

/* ---------------- 账号 ↔ 渠道绑定（2026-12-14 操作即绑定） ----------------
 * 用户裁决：渠道操作员在 /qrc?cid=X 页认领二维码或提交解锁时，把该账号记到渠道 X 名下。
 * 绑定是单向的：账号只归第一个操作它的渠道（acc.channelId 空才写），之后其他渠道不再看到它。
 * 未绑定账号 = 公共池：所有渠道页都看得到，谁先操作谁得。
 *
 * 为什么另存字段而不是只靠 qrSessions.owner：owner 记的是「谁扫的码」，
 * 而「待解锁账号」根本不是码，没有 owner 可依附；账号归属必须是账号级事实
 * （账号被绑走后，它的历史扫码记录也跟着走）。 */
export async function bindAccountChannel(accountId, cid) {
  const k = String(cid || '');
  if (!isValidChannelKey(k)) return null;
  let out = null;
  await lock(async () => {
    const d = db();
    const acc = d.accounts?.[accountId];
    if (!acc) return;
    if (!channelsMap(d)[k]) return; // 渠道必须存在，防止孤儿 key 写进账号
    /* 已绑定：幂等返回现状（含已绑别的渠道——先到先得，不抢） */
    if (acc.channelId) { out = acc; return; }
    acc.channelId = k;
    acc.channelBoundAt = Date.now();
    acc.updatedAt = Date.now();
    persist(d);
    out = acc;
  });
  if (out) bus.emit('account', out);
  return out;
}

/** 账号级渠道解绑（运维修正用；正常流程不调用） */
export async function unbindAccountChannel(accountId) {
  let out = null;
  await lock(async () => {
    const d = db();
    const acc = d.accounts?.[accountId];
    if (!acc || !acc.channelId) return;
    acc.channelId = '';
    acc.channelBoundAt = 0;
    acc.updatedAt = Date.now();
    persist(d);
    out = acc;
  });
  if (out) bus.emit('account', out);
  return out;
}

/** 账号对渠道是否可见：未带 cid（总台）= 全可见；带 cid = 未绑定（公共池）或已绑定本渠道。
 *  已绑定其它渠道的账号从本渠道页消失——这就是「只展示对应 cid 的账号」。 */
export function channelAccountVisible(acc, cid) {
  const k = String(cid || '');
  if (!isValidChannelKey(k)) return true;
  const bound = String(acc?.channelId || '');
  return !bound || bound === k;
}

/** 扫码记录对渠道是否可见：记录跟账号走——账号已绑定本渠道即可见；
 *  未绑定账号的记录只归「扫它的那个渠道」（owner 命中），避免公共池的历史记录
 *  在每个渠道页重复刷屏。 */
export function channelSessionVisible(session, acc, cid) {
  const k = String(cid || '');
  if (!isValidChannelKey(k)) return true;
  if (String(acc?.channelId || '') === k) return true;
  return String(session?.owner || '') === k;
}

/** 今天 00:00（UTC+8）的毫秒。刻意不用 setHours——那走服务器本地时区，
 *  部署到 UTC 机器上「今日」会整体偏 8 小时（见 src/util/day.js 头注释）。 */
function startOfToday() {
  return dayStartMs(todayKey());
}

/* ---------------- 扫码按日账本（2026-12-14） ----------------
 * 为什么单独存：qrSessions 有 500 条上限，rolling 裁掉后按日统计就成了「最近 500 条
 * 里每天的条数」，越久越失真。db.qrDaily 是不裁剪的累计计数器。
 *
 * 形状：{ 'YYYY-MM-DD': { <owner>: n } }   —— 日期一律 UTC+8 日历日
 * 与 qrStats / qrSessions 一样**不进迁移**（懒初始化）：老库缺键时读侧返回空，
 * 不能因为读一次就迁移落盘（踩「dryRun 不写库」契约）。
 *
 * 口径与 channelStatsOf 完全一致：owner 精确等于渠道账号 id、且复核通过（confirmed）。
 * 旧数据（本功能上线前）没有按日账本，只能从 qrSessions 现存明细回填——
 * 那是唯一可取的历史来源，500 条上限之外的部分无法恢复。
 */
const QR_DAILY_CAP_DAYS = 800; // 约两年多；按日聚合后每天一个整数，体积可忽略

function qrDailyMap(d) {
  if (!d.qrDaily || typeof d.qrDaily !== 'object' || Array.isArray(d.qrDaily)) d.qrDaily = {};
  return d.qrDaily;
}

/** 记一次扫码（同步改 d，由调用方 persist）。day 缺省=当前 UTC+8 日。 */
function bumpDailyScan(d, owner, ts = Date.now()) {
  const who = String(owner || '').slice(0, 64) || '未认领';
  const day = dayKeyOf(ts);
  const m = qrDailyMap(d);
  const bucket = (m[day] = m[day] && typeof m[day] === 'object' ? m[day] : {});
  bucket[who] = (Number(bucket[who]) || 0) + 1;
  /* 只保留最近 N 天，防无限增长（按 key 排序即按日期排序，定长零填充格式） */
  const keys = Object.keys(m).sort();
  if (keys.length > QR_DAILY_CAP_DAYS) {
    for (const k of keys.slice(0, keys.length - QR_DAILY_CAP_DAYS)) delete m[k];
  }
  return bucket[who];
}

/** 读一侧的按日账本（不回填、不写入，纯读）。
 *  db.qrDaily 缺失时**只从 qrSessions 现算**，不落盘——保证「读不写库」。 */
function qrDailyOf(d) {
  const stored = d.qrDaily && typeof d.qrDaily === 'object' && !Array.isArray(d.qrDaily) ? d.qrDaily : null;
  if (stored) return stored;
  /* 无账本（功能上线前的老库）：从现存 qrSessions 聚合一份临时视图 */
  const out = {};
  for (const s of qrSessionsArr(d)) {
    if (s.status !== 'confirmed' || closeOnlyCredit(s)) continue;
    const at = Number(s.resolvedAt || s.createdAt || 0);
    if (!at) continue;
    const day = dayKeyOf(at);
    const who = String(s.owner || '').slice(0, 64) || '未认领';
    (out[day] = out[day] || {})[who] = (Number(out[day][who]) || 0) + 1;
  }
  return out;
}

/** 渠道扫码按日统计（渠道页「按日期范围查询」的数据源）。
 *  @param {{from?:string,to?:string,channelUserId?:string}} 范围含两端，UTC+8 日历日；缺省=今天
 *  @returns {{tz:string, from:string, to:string, days:Array<{day,total,byChannel:Array<{id,email,count}>}>, channels:Array<{id,email,total}>, total:number, grandTotal:number}}
 */
export function channelScanDaily({ from = '', to = '', channelUserId = '' } = {}) {
  const d = db();
  const today = todayKey();
  let toKey = isDayKey(to) ? String(to) : today;
  let fromKey = isDayKey(from) ? String(from) : toKey;
  if (fromKey > toKey) [fromKey, toKey] = [toKey, fromKey];

  const dayKeys = dayKeyRange(fromKey, toKey);
  const daily = qrDailyOf(d);

  /* 渠道账号 id → 邮箱（byChannel 里给可读名字；旧 db.channels key 不再展示） */
  const users = Object.values(usersMap(d)).filter((u) => u.role === 'channel');
  const nameOf = new Map(users.map((u) => [u.id, u.email || '']));

  const perChannel = new Map(); // id → 区间内合计
  const days = dayKeys.map((day) => {
    const bucket = daily[day] || {};
    let dayTotal = 0;
    const byChannel = [];
    for (const [id, n] of Object.entries(bucket)) {
      if (channelUserId && channelUserId !== id) continue;
      const c = Number(n) || 0;
      if (!c) continue;
      dayTotal += c;
      perChannel.set(id, (perChannel.get(id) || 0) + c);
      byChannel.push({ id, email: nameOf.get(id) || '', count: c });
    }
    byChannel.sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
    return { day, total: dayTotal, byChannel };
  });

  const channels = [...perChannel.entries()]
    .map(([id, total]) => ({ id, email: nameOf.get(id) || '', total }))
    .sort((a, b) => b.total - a.total || a.id.localeCompare(b.id));

  return {
    tz: DAY_TZ_LABEL,
    /* 今日的 UTC+8 日键：前端「今天/近N天」快捷按钮据此算，绝不用浏览器本地时区
       （操作员在 UTC 或美西时，本地「今天」和账本口径差一天）。 */
    today,
    from: fromKey,
    to: toKey,
    days,
    channels,
    total: channels.reduce((n, c) => n + c.total, 0),
    grandTotal: Object.values(daily).reduce(
      (n, bucket) => n + (channelUserId
        ? Number(bucket[channelUserId]) || 0
        : Object.values(bucket).reduce((sum, count) => sum + (Number(count) || 0), 0)),
      0
    )
  };
}

/** 按渠道账号聚合扫码会话：total / today / lastAt + accounts（名下账号数）。
 *  扫码数口径 = qrSessions.owner 精确等于渠道账号 id 且**复核通过**（confirmed）——
 *  谁是扫码人就算谁的，账号事后绑定不给渠道补记历史（防追溯虚增）。
 *  legacy 渠道 key（db.channels 旧数据）已作废（2026-12-14 用户裁决），
 *  这里只统计 role=channel 的系统账号。 */
function channelStatsOf(d) {
  const users = Object.values(usersMap(d)).filter((u) => u.role === 'channel');
  const today = startOfToday();
  const out = {};
  for (const u of users) out[u.id] = { total: 0, today: 0, lastAt: 0, accounts: 0 };
  /* 旧 db.channels 键（已作废，仅为老库/旧测试保留统计口径，新数据不再写入） */
  for (const k of Object.keys(channelsMap(d))) if (!out[k]) out[k] = { total: 0, today: 0, lastAt: 0, accounts: 0 };
  for (const acc of Object.values(d.accounts || {})) {
    const b = String(acc?.channelUserId || '');
    if (out[b]) out[b].accounts++;
    const legacy = String(acc?.channelId || '');
    if (!b && out[legacy]) out[legacy].accounts++;
  }
  for (const s of qrSessionsArr(d)) {
    const o = String(s.owner || '');
    if (!out[o]) continue;
    if (s.status !== 'confirmed' || closeOnlyCredit(s)) continue;
    const e = out[o];
    e.total++;
    const at = Number(s.resolvedAt || s.createdAt || 0);
    if (at >= today) e.today++;
    if (at > e.lastAt) e.lastAt = at;
  }
  return out;
}

/** 渠道总览统计：渠道账号数、今日扫码数、累计扫码数、今日活跃渠道数、名下账号数、未绑定账号数 */
export function channelOverview() {
  const d = db();
  const users = Object.values(usersMap(d)).filter((u) => u.role === 'channel');
  const stat = channelStatsOf(d);
  let today = 0;
  let total = 0;
  let activeToday = 0;
  let accounts = 0;
  for (const u of users) {
    const e = stat[u.id] || {};
    today += Number(e.today || 0);
    total += Number(e.total || 0);
    accounts += Number(e.accounts || 0);
    if (Number(e.today || 0) > 0) activeToday++;
  }
  /* 公共池：没归属任何渠道账号的 Google 账号数 */
  const all = Object.values(d.accounts || {});
  const unbound = all.filter((a) => !String(a?.channelUserId || a?.channelId || '')).length;
  return { channels: users.length, today, total, activeToday, accounts, unbound };
}

/* ================================================================== *
 * 系统账号（登录体系，2026-12-14 用户裁决）
 * ------------------------------------------------------------------
 * db.users   = { <userId>: {id,email,role,passwordHash,createdAt,updatedAt,createdBy,disabled} }
 * db.sessions= { <token>: {userId,createdAt,expiresAt,ua} }
 *
 * 与 channels/qrStats 一样**不进迁移**（懒初始化），否则老库/测试夹具一读就
 * 触发迁移落盘，踩「dryRun 不写库」契约。
 *
 * 账号 id = 16 位字母数字（src/auth.js#makeUserId），登录名 = 邮箱。
 * 密码**只留 scrypt 哈希**（2026-12-14 用户裁决：取消「管理员查看密码」，
 * 明文不再落库；新密码只在创建/重置那一刻回传给调用者）。
 * ================================================================== */

function usersMap(d) {
  d.users = d.users && typeof d.users === 'object' && !Array.isArray(d.users) ? d.users : {};
  return d.users;
}

function sessionsMap(d) {
  d.sessions = d.sessions && typeof d.sessions === 'object' && !Array.isArray(d.sessions) ? d.sessions : {};
  return d.sessions;
}

/**
 * 用户视图。不含哈希——哈希只在 authenticate 内部用。
 * 明文密码也不在任何读接口下发（取消查看密码功能），创建/重置时才一次性回传。
 */
function userOut(u) {
  return {
    id: u.id,
    email: u.email || '',
    role: u.role,
    roleLabel: ROLE_LABEL[u.role] || u.role,
    disabled: Boolean(u.disabled),
    createdAt: Number(u.createdAt || 0),
    updatedAt: Number(u.updatedAt || 0),
    createdBy: u.createdBy || '',
    lastLoginAt: Number(u.lastLoginAt || 0)
  };
}

const normEmail = (v) => String(v == null ? '' : v).trim().toLowerCase();

export function isValidUserEmail(email) {
  const e = normEmail(email);
  return e.length >= 3 && e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
}

/** 用户列表（不含哈希）。不带 role 过滤时返回全部。 */
export function listUsers({ role = '' } = {}) {
  const d = db();
  const out = Object.values(usersMap(d)).map(userOut);
  out.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  return role ? out.filter((u) => u.role === role) : out;
}

export function getUser(id) {
  const u = usersMap(db())[String(id || '')];
  return u ? userOut(u) : null;
}

export function getUserByEmail(email) {
  const e = normEmail(email);
  if (!e) return null;
  const u = Object.values(usersMap(db())).find((x) => x.email === e);
  return u ? userOut(u) : null;
}

export function countUsers() {
  return Object.keys(usersMap(db())).length;
}

/**
 * 建账号：id 自动生成（16 位），密码随机生成并回传一次。
 * 校验：邮箱唯一、角色合法、角色创建者权限由 server 层判定（这里只做格式）。
 * @returns {Promise<{user?:object,password?:string,error?:string}>}
 */
export async function createUser({ email = '', role = 'channel', createdBy = '', password = '' } = {}) {
  let out = null;
  let error = '';
  let plain = '';
  await lock(async () => {
    const d = db();
    const m = usersMap(d);
    const em = normEmail(email);
    if (!isValidUserEmail(em)) {
      error = '邮箱格式不合法';
      return;
    }
    if (Object.values(m).some((u) => u.email === em)) {
      error = '该邮箱已存在账号';
      return;
    }
    if (!USER_ROLES.includes(role)) {
      error = '角色不合法';
      return;
    }
    let id;
    do { id = makeUserId(); } while (m[id] || d.accounts?.[id]);
    plain = String(password || '').trim() || makePassword();
    if (plain.length < 8) {
      error = '密码至少 8 位';
      return;
    }
    const now = Date.now();
    m[id] = {
      id,
      email: em,
      role,
      passwordHash: hashPassword(plain),
      disabled: false,
      createdAt: now,
      updatedAt: now,
      createdBy: String(createdBy || ''),
      lastLoginAt: 0
    };
    persist(d);
    out = userOut(m[id]);
  });
  return { user: out, password: out ? plain : '', error };
}

/** 改角色（超管专属，调用方判定权限） */
export async function setUserRole(id, role) {
  if (!USER_ROLES.includes(role)) return null;
  let out = null;
  await lock(async () => {
    const d = db();
    const u = usersMap(d)[String(id || '')];
    if (!u) return;
    if (u.role === role) { out = userOut(u); return; }
    u.role = role;
    /* 改角色后可能变成/不再是「渠道」：明文保留无害（非渠道角色不下发），
       反而升级回渠道时还能看回原密码。 */
    u.updatedAt = Date.now();
    persist(d);
    out = userOut(u);
  });
  return out;
}

/** 重置/修改密码；返回新密码（调用方一次展示）。 */
export async function setUserPassword(id, password = '') {
  let out = null;
  let error = '';
  let plain = '';
  await lock(async () => {
    const d = db();
    const u = usersMap(d)[String(id || '')];
    if (!u) { error = '账号不存在'; return; }
    plain = String(password || '').trim() || makePassword();
    if (plain.length < 8) { error = '密码至少 8 位'; return; }
    u.passwordHash = hashPassword(plain);
    /* 历史库里可能残留 passwordPlain（旧「查看渠道密码」功能），改密时顺手清掉 */
    if ('passwordPlain' in u) delete u.passwordPlain;
    u.updatedAt = Date.now();
    /* 改密即踢下线：旧会话全部失效（本人被管理员重置时避免旧标签页继续可用） */
    const ss = sessionsMap(d);
    for (const [tok, s] of Object.entries(ss)) if (s.userId === u.id) delete ss[tok];
    persist(d);
    out = userOut(u);
  });
  return { user: out, password: out ? plain : '', error };
}

export async function removeUser(id) {
  let removed = false;
  await lock(async () => {
    const d = db();
    const m = usersMap(d);
    const k = String(id || '');
    if (!m[k]) return;
    delete m[k];
    const ss = sessionsMap(d);
    for (const [tok, s] of Object.entries(ss)) if (s.userId === k) delete ss[tok];
    /* 渠道账号被删 → 名下账号解绑回公共池（不留悬空 channelUserId） */
    for (const acc of Object.values(d.accounts || {})) {
      if (String(acc?.channelUserId || '') === k) {
        acc.channelUserId = '';
        acc.channelId = '';
        acc.channelBoundAt = 0;
        acc.updatedAt = Date.now();
      }
    }
    persist(d);
    removed = true;
  });
  return removed;
}

/* ---------------- 会话（Cookie 令牌 → userId） ---------------- */

export async function createSession(userId, { ua = '', ttlMs = SESSION_TTL_MS } = {}) {
  let token = '';
  await lock(async () => {
    const d = db();
    const u = usersMap(d)[String(userId || '')];
    if (!u || u.disabled) return;
    const ss = sessionsMap(d);
    /* 顺手清理过期会话，避免 sessions 无限增长 */
    const now = Date.now();
    for (const [tok, s] of Object.entries(ss)) if (!(Number(s.expiresAt) > now)) delete ss[tok];
    do { token = makeSessionToken(); } while (ss[token]);
    ss[token] = { userId: u.id, createdAt: now, expiresAt: now + ttlMs, ua: String(ua || '').slice(0, 200) };
    u.lastLoginAt = now;
    persist(d);
  });
  return token;
}

/** 解析会话 → 用户（含 passwordHash 的原始记录不带出，只给视图）。无效/过期/停用返回 null。 */
export function userForToken(token) {
  if (!isValidSessionToken(token)) return null;
  const d = db();
  const s = sessionsMap(d)[token];
  if (!s) return null;
  if (!(Number(s.expiresAt) > Date.now())) return null;
  const u = usersMap(d)[s.userId];
  if (!u || u.disabled) return null;
  return userOut(u);
}

export async function destroySession(token) {
  if (!isValidSessionToken(token)) return false;
  let ok = false;
  await lock(async () => {
    const d = db();
    const ss = sessionsMap(d);
    if (ss[token]) { delete ss[token]; persist(d); ok = true; }
  });
  return ok;
}

/** 校验邮箱+密码；成功返回用户视图，失败 null。停用账号一律拒绝。 */
export function authenticate(email, password) {
  const d = db();
  const em = normEmail(email);
  if (!em || !password) return null;
  const u = Object.values(usersMap(d)).find((x) => x.email === em);
  if (!u || u.disabled) return null;
  if (!verifyPassword(password, u.passwordHash)) return null;
  return userOut(u);
}

/**
 * 首个超管自举（启动时调用）：库里有任何系统账号就什么都不做。
 *
 * 凭据来源优先级（逐字段独立回退，2026-12-14）：
 *   1. 环境变量 FOOGLE_ADMIN_EMAIL / FOOGLE_ADMIN_PASSWORD（部署级临时覆盖）
 *   2. 配置 auth.adminEmail / auth.adminPassword（config/settings.json，
 *      settings.json 在 .gitignore 里，明文放这里不进仓库）
 *   3. 内置默认邮箱 admin@foogle.local / 随机 24 位密码
 *
 * 密码若是随机生成的，只写日志一次（用户裁决：启动自动建 + 日志打印密码）。
 * 只在「空库首启」生效一次——之后改配置不会重置任何账号密码。
 * @returns {Promise<{user:object,password:string,source:{email:string,password:string}}|null>}
 */
export async function ensureBootstrapAdmin() {
  if (countUsers() > 0) return null;
  const cfgAuth = config.auth || {};
  const cfgEmail = String(cfgAuth.adminEmail || '').trim();
  const cfgPassword = String(cfgAuth.adminPassword || '').trim();
  const envEmail = String(process.env.FOOGLE_ADMIN_EMAIL || '').trim();
  const envPassword = String(process.env.FOOGLE_ADMIN_PASSWORD || '').trim();

  const email = normEmail(envEmail || cfgEmail || 'admin@foogle.local');
  const givenPassword = envPassword || cfgPassword;
  const source = {
    email: envEmail ? 'env' : cfgEmail ? 'config' : 'default',
    password: envPassword ? 'env' : cfgPassword ? 'config' : 'random'
  };
  const r = await createUser({ email, role: 'super', createdBy: 'bootstrap', password: givenPassword || makePassword() });
  if (!r.user) {
    /* 空库首启建不出号要大声失败——静默 null 会让操作者以为建好了却登不进去
       （邮箱不合法 / 密码不足 8 位是仅有的两种可能）。 */
    throw new Error(`首个超管创建失败（${email}）：${r.error || '未知原因'}。检查 config.auth 或 FOOGLE_ADMIN_* 环境变量`);
  }
  return { user: r.user, password: r.password, source };
}

/* ---------------- 系统账号 ↔ Google 账号的归属（渠道维度） ---------------- */

// 只能在库锁内调用。管理员预分配和历史归属优先。
function bindChannelOnce(d, acc, uid) {
  const user = usersMap(d)[uid];
  if (!acc || !user || user.role !== 'channel' || user.disabled || acc.channelUserId || acc.channelId) return false;
  acc.channelUserId = acc.channelId = uid;
  acc.updatedAt = acc.channelBoundAt = Date.now();
  return true;
}

export async function bindAccountToChannelUser(accountId, userId) {
  const uid = String(userId || '');
  if (!isValidUserId(uid)) return null;
  let out = null;
  await lock(async () => {
    const d = db();
    const u = usersMap(d)[uid];
    const acc = d.accounts?.[accountId];
    if (!acc || !u || u.role !== 'channel') return;
    if (bindChannelOnce(d, acc, uid)) persist(d);
    out = acc;
  });
  if (out) bus.emit('account', out);
  return out;
}

export const QR_CLAIM_MS = 120_000;
export function liveQrLease(acc) {
  const lease = acc?.qrClaim;
  return lease?.owner && lease.expiresAt > Date.now() ? lease : null;
}

// 永久归属限定渠道范围，临时认领进一步限制并发访问。
export function channelUserCanSeeAccount(acc, user) {
  if (!user || user.role !== 'channel') return true;
  const bound = String(acc?.channelUserId || acc?.channelId || '');
  const lease = liveQrLease(acc);
  return (!bound || bound === user.id) && (!lease || lease.owner === user.id);
}

/** 扫码记录对渠道账号是否可见：账号已归本人 → 是；未绑定账号 → 只看本人扫的。 */
export function channelUserSessionVisible(session, acc, user) {
  if (!user || user.role !== 'channel') return true;
  if (!channelUserCanSeeAccount(acc, user)) return false;
  const bound = String(acc?.channelUserId || acc?.channelId || '');
  if (bound === user.id) return true;
  if (bound) return false;
  return String(session?.owner || '') === user.id;
}

/** 渠道账号列表 + 每人名下账号数/扫码数（渠道页与扫码台共用）。
 *  旧 db.channels 键已作废（2026-12-14 用户裁决），这里只列 role=channel 的系统账号。 */
export function channelUserStats() {
  return channelStatsOf(db());
}

/* ---------------- QR 扫码会话（2026-12-14 ScanSession 化） ----------------
 * 一张 QR 码一条 session：产码 open → 认领 claim → 复核 verifying → 终态 resolve。
 * status 活动集 pending|claimed|verifying；终态 confirmed|rejected|aborted|failed|expired|unverified（幂等）。
 * 每账号同时只许一条活动 session（open 时把旧活动标 expired）——幽灵双卡从机制上消失。
 * 明细账=qrSessions 本身；qrStats.counts 继续累计 confirmed 给身份徽章。 */
const QR_SESSION_CAP = 500;
const QR_ACTIVE = new Set(['pending', 'claimed', 'verifying']);
const QR_TERMINAL = new Set(['confirmed', 'rejected', 'aborted', 'failed', 'expired', 'unverified', 'replaced', 'system_error']);

function qrSessionsArr(d) {
  d.qrSessions = Array.isArray(d.qrSessions) ? d.qrSessions : [];
  return d.qrSessions;
}

export function qrSessionActive(accountId) {
  return qrSessionsArr(db()).find((s) => s.accountId === accountId && QR_ACTIVE.has(s.status)) || null;
}

export function qrSessionList(limit = 60) {
  return qrSessionsArr(db()).slice(-Math.max(1, limit)).reverse().map(({claimId, ...s}) => {
    if (closeOnlyCredit(s)) return { ...s, status: 'unverified', verdict: 'unverified', detail: '旧记录仅凭关页判定，无法核实扫码结果' };
    if (s.status === 'failed' && s.detail === '仅检测到页面跳转，未确认扫码成功') {
      return { ...s, status: 'unverified', verdict: 'unverified', detail: '只记录到页面跳转，没有最终复核结果' };
    }
    return s;
  });
}

/* 收养在飞码（迁移兜底）：shell.state 活动但 qrSessions 无记录时按 shell 现场补建一条。
   覆盖旧进程产码→新代码重启的场景——不然 claim/resolve 全部 409，在飞码变死卡。
   只能在 lock 内调用（同步改 d，由调用方 persist）。 */
function qrAdoptActive(d, accountId) {
  let s = qrSessionsArr(d).find((x) => x.accountId === accountId && QR_ACTIVE.has(x.status));
  if (s) return s;
  const acc = d.accounts?.[accountId];
  const sh = acc?.agy?.shell || {};
  if (!acc || sh.refreshRequested || !['manual_qr', 'manual_checking', 'unlocking'].includes(sh.state || '')) return null;
  const lease = liveQrLease(acc);
  const owner = lease?.owner || '';
  s = {
    id: `qr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    accountId, email: acc.email, refreshIdx: Number(sh.refresh || 0),
    createdAt: Number(sh.checkedAt || Date.now()),
    status: ['manual_checking', 'unlocking'].includes(sh.state) ? 'verifying' : (owner ? 'claimed' : 'pending'),
    owner, claimId: lease?.id || '', claimedAt: lease?.at || 0,
    via: '', verdict: '', detail: '收编迁移前的在飞码', resolvedAt: 0
  };
  qrSessionsArr(d).push(s);
  return s;
}

/** 队列页读路径用：给壳层活动账号补 session（幂等），返回收编的 session 或 null。 */
export async function qrSessionEnsure(acc) {
  return lock(async () => {
    const d = db();
    const s = qrAdoptActive(d, acc?.id);
    if (s) persist(d);
    return s;
  });
}

// Keep the original claim until delivery finishes. Polling must not adopt a
// phantom session while the old image is being replaced.
export async function requestQrRefresh(accountId, {owner, sessionId, claimId, leaseMs, limit, expired = false}) {
  return lock(async () => {
    const d = db();
    const sh = d.accounts?.[accountId]?.agy?.shell;
    const s = qrSessionsArr(d).find(x => x.accountId === accountId && QR_ACTIVE.has(x.status));
    if (sh?.state !== 'manual_qr' || !s || s.id !== sessionId || s.status !== 'claimed' ||
        !owner || s.owner !== owner || Date.now() - s.claimedAt >= leaseMs) {
      return {ok:false, error:'二维码或认领状态已变化，请刷新页面'};
    }
    const lease = liveQrLease(d.accounts[accountId]);
    if (s.claimId && (lease?.id !== s.claimId || claimId !== s.claimId)) return {ok:false,error:'认领已失效'};
    if (sh.refreshRequested) return {ok:true, duplicate:true, startedAt:sh.refreshStartedAt};
    if (Number(sh.refresh || 0) >= limit) return {ok:false, error:`已达换新上限 ${limit} 次`};
    const startedAt = Date.now();
    if (lease) Object.assign(lease,{at:startedAt,expiresAt:startedAt+leaseMs});
    Object.assign(sh,{refreshRequested:true, refreshStartedAt:startedAt, checkedAt:startedAt, qrUrl:'', scanOwner:owner});
    Object.assign(s,{refreshStartedAt:startedAt, expiredAtRefresh:expired, claimedAt:startedAt});
    persist(d);
    return {ok:true, startedAt};
  });
}

export async function qrSessionOpen(acc, { refreshIdx = 0, owner = '' } = {}) {
  return lock(async () => {
    const d = db();
    const ss = qrSessionsArr(d);
    for (const s of ss) {
      if (s.accountId === acc.id && QR_ACTIVE.has(s.status)) {
        s.status = s.refreshStartedAt && !s.expiredAtRefresh ? 'replaced' : 'expired';
        s.verdict = s.status;
        s.resolvedAt = Date.now();
        if (s.refreshStartedAt) {
          s.via = 'manual';
          s.detail = s.expiredAtRefresh ? '到期后换码' : '主动换码';
        } else if (!s.detail) s.detail = '被新码顶替';
      }
    }
    /* 上轮判决继承：过了验证门又出新码 = Google 连环挑战（API 探测仍要验证），
       在新码 session 上写明因果——不然「通过了还让你扫」读成矛盾（2026-12-14 反馈） */
    let prevVerdict = '';
    for (let i = ss.length - 1; i >= 0; i--) {
      const t = ss[i];
      if (t.accountId === acc.id && QR_TERMINAL.has(t.status)) {
        prevVerdict = closeOnlyCredit(t) ? 'unverified' : t.verdict || t.status;
        break;
      }
    }
    const row = d.accounts?.[acc.id];
    const lease = liveQrLease(row);
    const who = lease?.owner || String(owner || '').slice(0, 64);
    if (row?.agy?.shell) row.agy.shell.scanOwner = who;
    const s = {
      id: `qr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      accountId: acc.id, email: acc.email, refreshIdx: Number(refreshIdx) || 0,
      createdAt: Date.now(), status: who ? 'claimed' : 'pending',
      owner: who, claimId: lease?.id || '', claimedAt: who ? Date.now() : 0, firstClaimedAt: who ? Date.now() : 0, via: '', verdict: '',
      detail: prevVerdict === 'confirmed' ? '上轮验证门已过、账号仍未解锁——Google 重新挑战，需再扫一轮' : '',
      resolvedAt: 0
    };
    ss.push(s);
    if (ss.length > QR_SESSION_CAP) {
      const removed = ss.splice(0, ss.length - QR_SESSION_CAP);
      // 滚出明细后已无法再从读侧扣除，避免历史误计重新出现。
      if (d.qrStats?.counts) discountCloseOnly(d.qrStats.counts, removed);
    }
    persist(d);
    return s;
  });
}

/** 认领：无持有/本人续租/租约过期可接管。返回 {ok, session?, error?, claimedBy?} */
export async function qrSessionClaim(accountId, owner, { leaseMs = QR_CLAIM_MS, actor, renew = false, claimId = '', stale } = {}) {
  return lock(async () => {
    const d = db();
    const acc = d.accounts?.[accountId];
    const who = String(owner || '').slice(0,64);
    const current = liveQrLease(acc);
    if (!who || (actor && (actor.id !== who || !acc || acc.deleted || acc.external || acc.role === 'master' ||
        acc.status === 'dead' || acc.screen?.state === 'dead' || !channelUserCanSeeAccount(acc,actor)))) {
      return {ok:false,error:'账号已不可认领'};
    }
    if ((current && current.owner !== who) || (renew && (!current || claimId !== current.id))) {
      return {ok:false,error:'认领已变化，请刷新队列'};
    }
    let sh=acc?.agy?.shell;
    let s=qrSessionsArr(d).find(x=>x.accountId===accountId && QR_ACTIVE.has(x.status));
    // 仅在明确认领时结清已停止的旧任务。锁内再次核对快照，不能把旧复核挂到新认领上。
    if (stale && !current && sh?.checkedAt===stale.checkedAt && (!s || s.id===stale.sessionId)) {
      const result=stale.state==='qr_unverified'?'unverified':'system_error';
      if (s) Object.assign(s,{status:result,verdict:result,detail:stale.detail,resolvedAt:Date.now()});
      acc.agy.shell=sh={state:stale.state,detail:stale.detail,checkedAt:Date.now()};
      s=null;
    }
    if (!current && (s?.status==='verifying' || sh?.refreshRequested || ['manual_checking','unlocking'].includes(sh?.state))) {
      return {ok:false,error:'当前任务处理中，暂不可认领'};
    }
    if (!s && (!acc || (!current && sh?.state!=='manual_qr' &&
        (!acc.agy?.refreshToken || acc.agy.unlock?.state==='unlocked' || acc.agy.requestProbe?.ok)))) {
      return {ok:false,error:'当前账号无待处理任务'};
    }
    const now=Date.now();
    if (s?.owner && !s.claimId && s.owner!==who && now-s.claimedAt<leaseMs) return {ok:false,error:'已有认领人'};
    const id=current?.id || crypto.randomUUID();
    if (acc) acc.qrClaim={id,owner:who,at:now,expiresAt:now+leaseMs};
    if (s) {
      if (s.claimId!==id || !s.firstClaimedAt) s.firstClaimedAt=now;
      Object.assign(s,{owner:who,claimId:id,claimedAt:now});
      if (s.status==='pending') s.status='claimed';
      if (sh) sh.scanOwner=who;
    }
    persist(d);
    return {ok:true,claimId:id,session:s};
  });
}

export async function qrSessionRelease(accountId, owner, claimId) {
  return lock(async () => {
    const d = db();
    const acc=d.accounts?.[accountId];
    const lease=liveQrLease(acc);
    if (!lease || lease.owner!==owner || (claimId!==undefined && lease.id!==claimId)) return {ok:false,error:'认领已变化'};
    const s=qrSessionsArr(d).find(x=>x.accountId===accountId && QR_ACTIVE.has(x.status));
    if (s?.status==='verifying' || acc.agy?.shell?.refreshRequested) return {ok:false,error:'处理中，暂不可释放'};
    delete acc.qrClaim;
    if (acc.agy?.shell) acc.agy.shell.scanOwner='';
    if (s && s.claimId===lease.id) {
      s.owner = '';
      s.claimedAt = 0;
      s.claimId = '';
      s.firstClaimedAt = 0;
      if (s.status === 'claimed') s.status = 'pending'; // verifying 中释放不回退
    }
    persist(d);
    return {ok:true};
  });
}

export async function qrSessionVerifying(accountId, via = '', { sessionId, phase } = {}) {
  return lock(async () => {
    const d = db();
    const s = sessionId
      ? qrSessionsArr(d).find(x => x.id === sessionId && x.accountId === accountId && x.status === 'verifying')
      : qrAdoptActive(d, accountId);
    if (!s) return null;
    const lease=liveQrLease(d.accounts?.[accountId]);
    if (lease && lease.id===s.claimId) lease.expiresAt=Date.now()+QR_CLAIM_MS;
    s.status = 'verifying';
    if (phase === 'progress') s.progressAt ||= Date.now();
    if (phase === 'review') s.reviewAt ||= Date.now();
    if (via) s.via = String(via).slice(0, 40);
    persist(d);
    return s;
  });
}

/** 终局写入：幂等——已终态的 session 不再写（晚到的信号不覆盖先到的判决）。 */
export async function qrSessionResolve(accountId, { result, via = '', detail = '', owner = '', sessionId = '' } = {}) {
  return lock(async () => {
    const d = db();
    const s = sessionId
      ? qrSessionsArr(d).find(x => x.accountId === accountId && x.id === sessionId && QR_ACTIVE.has(x.status))
      : qrAdoptActive(d, accountId);
    if (!s || !QR_TERMINAL.has(result)) return null;
    if (result === 'confirmed' && (via === 'scan_closed' || s.via === 'scan_closed')) {
      result = 'aborted';
      via = 'scan_closed';
      detail = '验证页已关闭，未确认扫码成功';
    }
    if (result === 'confirmed' && (!sessionId || s.status !== 'verifying')) return null;
    s.status = result;
    s.verdict = result;
    if (via) s.via = String(via).slice(0, 40);
    if (detail) s.detail = String(detail).slice(0, 200);
    if (owner) s.owner = String(owner).slice(0, 64);
    s.resolvedAt = Date.now();
    const acc=d.accounts?.[accountId];
    const lease=liveQrLease(acc);
    const owns=lease && lease.id===s.claimId && lease.owner===s.owner;
    if (owns && result==='confirmed' && !acc.deleted && !acc.external && acc.role!=='master') {
      bindChannelOnce(d,acc,lease.owner);
    }
    if (owns && result!=='rejected') {
      delete acc.qrClaim;
      if (acc.agy?.shell) acc.agy.shell.scanOwner='';
    }
    if (result === 'confirmed') {
      d.qrStats = d.qrStats || { counts: {}, log: [] };
      d.qrStats.counts = d.qrStats.counts || {};
      const who = s.owner || '未认领';
      d.qrStats.counts[who] = (d.qrStats.counts[who] || 0) + 1;
      /* 按日账本（2026-12-14）：qrSessions 只留 500 条会被裁，历史按日统计必须另存。
         只在 confirmed 终局记一次——qrSessionResolve 本身幂等（已终态不再写）。 */
      bumpDailyScan(d, who, Date.now());
    }
    persist(d);
    return s;
  });
}

/** 删除账号；删母号时其子号降级为 standalone 并写一条 history */
/**
 * 子号转移：把 ids 里的账号挂到目标母号下（跨母号搬家）。
 *
 * 校验顺序很重要——先算清楚「能不能转」，再动库：
 *   1. 目标必须存在；standalone 会就地升级成 master（它要开始带孩子了）
 *   2. 不能把账号转给自己
 *   3. 防环：沿目标的 parentId 向上走，撞到待转账号就说明目标本身是它的子孙
 *   4. 容量：目标已挂子号 + 本次待转 > capacity 时整体拒绝（force=true 才越权）
 * 已是目标子号的按「跳过」处理，不算错误——批量转移天然会重复点。
 *
 * @returns {Promise<{ok:boolean, transferred:number, skipped:Array, errors:Array, target:object|null, capacity:object|null}>}
 */
export async function transferChildren(ids, toParentId, { force = false } = {}) {
  const result = { ok: true, transferred: 0, skipped: [], errors: [], target: null, capacity: null };
  const list = [...new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String))];
  if (!list.length) {
    result.ok = false;
    result.errors.push({ error: '缺少待转移的账号' });
    return result;
  }
  await lock(async () => {
    const d = db();
    const now = Date.now();
    const target = d.accounts[String(toParentId || '')];
    if (!target) {
      result.ok = false;
      result.errors.push({ error: `目标母号不存在: ${toParentId || '(空)'}` });
      return;
    }
    /* standby / child 被指定成目标 → 就地升成母号；capacity 沿用默认席位上限 */
    if (target.role !== 'master') {
      target.role = 'master';
      target.capacity = Number(target.capacity) > 0 ? Number(target.capacity) : defaultCapacity();
      target.parentId = '';
      target.parentEmail = '';
      target.updatedAt = now;
      result.targetUpgraded = true;
    }
    const cap = Number(target.capacity) > 0 ? Number(target.capacity) : defaultCapacity();
    const kids = Object.values(d.accounts).filter((a) => a.parentId === target.id);
    const already = kids.map((a) => a.id);
    const moving = [];
    for (const id of list) {
      const acc = d.accounts[id];
      if (!acc) { result.errors.push({ id, error: '账号不存在' }); continue; }
      if (id === target.id) { result.errors.push({ id, email: acc.email, error: '不能把账号转移到自己名下' }); continue; }
      if (acc.parentId === target.id) {
        result.skipped.push({ id, email: acc.email, reason: '已是该母号的子号' });
        continue;
      }
      /* 防环：目标是待转账号的后代时，转过去就成环（A→B→A） */
      let cur = target;
      let guard = 0;
      let cyclic = false;
      while (cur && guard++ < 64) {
        if (cur.id === acc.id) { cyclic = true; break; }
        cur = cur.parentId ? d.accounts[cur.parentId] : null;
      }
      if (cyclic) {
        result.errors.push({ id, email: acc.email, error: '构成母子环：目标是该账号的下级' });
        continue;
      }
      moving.push(acc);
    }
    result.capacity = { used: already.length, incoming: moving.length, limit: cap };
    if (!force && already.length + moving.length > cap) {
      result.ok = false;
      result.errors.push({
        id: target.id,
        email: target.email,
        error: `目标母号席位不足：已挂 ${already.length} + 待转 ${moving.length} > 上限 ${cap}`
      });
      return;
    }
    for (const acc of moving) {
      const from = acc.parentEmail || (acc.parentId ? d.accounts[acc.parentId]?.email : '') || '';
      acc.parentId = target.id;
      acc.parentEmail = target.email;
      acc.role = 'child';
      acc.capacity = 0;
      acc.updatedAt = now;
      acc.history = [].concat(acc.history || [], [
        {
          ts: now,
          type: 'parent_transferred',
          msg: from ? `从 ${from} 转移到 ${target.email}` : `挂载到 ${target.email}`
        }
      ]).slice(-60);
      result.transferred++;
    }
    d.seq = (Number(d.seq) || 0) + 1;
    persist(d);
    result.target = { id: target.id, email: target.email };
  });
  bus.emit('accounts', listAccounts());
  return result;
}

/**
 * 删除账号（带子号处置策略）。
 *
 * mode 决定母号被删时它的子号怎么活：
 *   detach（默认，历史行为）：子号降级 standalone，记录 parent_removed
 *   cascade：连子号一起删（递归收集所有后代，子号也走自己的代理回池）
 *   transfer：先把子号整体搬到 transferTo 指定的母号，转移失败则整体中止
 *             —— 宁可删不掉，也不要留下一批 parentId 悬空的孤儿
 * force：transfer 模式下允许超出目标母号席位上限
 *
 * @returns {Promise<{removed:number, cascaded:string[], detached:number, transferred:number, skipped:Array, errors:Array}>}
 */
export async function removeAccountsEx(ids, opts = {}) {
  const mode = ['detach', 'cascade', 'transfer'].includes(opts.mode) ? opts.mode : 'detach';
  const result = { removed: 0, cascaded: [], detached: 0, transferred: 0, skipped: [], errors: [] };
  const roots = [...new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean).map(String))];

  if (mode === 'transfer') {
    const all = listAccounts();
    const killSet = new Set(roots);
    const childIds = all.filter((a) => a.parentId && killSet.has(a.parentId)).map((a) => a.id);
    if (childIds.length) {
      const t = await transferChildren(childIds, opts.transferTo, { force: opts.force === true });
      result.transferred = t.transferred;
      result.skipped.push(...(t.skipped || []));
      if (t.errors?.length) result.errors.push(...t.errors);
      if (!t.ok) return result;
    }
  }

  await lock(async () => {
    const d = db();
    const now = Date.now();
    const queue = [...roots];
    if (mode === 'cascade') {
      let changed = true;
      while (changed) {
        changed = false;
        for (const acc of Object.values(d.accounts)) {
          if (!acc.parentId || !queue.includes(acc.parentId) || queue.includes(acc.id)) continue;
          queue.push(acc.id);
          result.cascaded.push(acc.email || acc.id);
          changed = true;
        }
      }
    }
    for (const id of queue) {
      const acc = d.accounts[id];
      if (!acc || (opts.skipArchived && (acc.deleted || acc.external))) continue;
      const wasMaster = acc.role === 'master' || Object.values(d.accounts).some((a) => a.parentId === id);
      if (wasMaster) {
        for (const child of Object.values(d.accounts)) {
          if (child.parentId !== id) continue;
          /* cascade 下这个子号本来就在待删队列里，不必先降级再删（否则 detached 计数虚高） */
          if (mode === 'cascade' && queue.includes(child.id)) continue;
          child.parentId = '';
          child.parentEmail = '';
          child.role = 'standalone';
          child.updatedAt = now;
          child.history = [].concat(child.history || [], [
            {
              ts: now,
              type: 'parent_removed',
              msg: `母号 ${acc.email} 已删除，自动降级为独立账号`
            }
          ]).slice(-60);
          result.detached++;
        }
      }
      delete d.accounts[id];
      result.removed++;
      /* 账号删除 → 占用代理自动回池（分配关系随账号消亡，代理本身保留） */
      for (const px of Object.values(d.proxies || {})) {
        const assigned = normalizeAssigned(px.assignedTo);
        if (assigned.includes(id)) {
          px.assignedTo = assigned.filter((x) => x !== id);
          if (!px.assignedTo.length) px.assignedAt = 0;
        }
      }
    }
    d.seq = (Number(d.seq) || 0) + 1;
    persist(d);
  });
  bus.emit('accounts', listAccounts());
  return result;
}

/** 兼容旧调用：只要删除条数（detach 语义，与历史一致） */
export async function removeAccounts(ids) {
  const r = await removeAccountsEx(ids, {});
  return r.removed;
}

/**
 * 软删（2026-12-14 用户裁决）：只把账号标记 deleted 从系统视野移除——
 * 记录留在 db 供审计/恢复，绝不碰 Roxy 窗口与窗内登录会话。
 * 顺带的系统侧收尾：poolContainerId 置空（不占池槽位）、直绑代理回池
 * （账号都删了还占着代理=泄漏；窗口内嵌的代理配置不受影响）。
 * 返回 {removed}
 */
export async function softRemoveAccounts(ids = []) {
  let removed = 0;
  const now = Date.now();
  for (const id of ids) {
    const acc = getAccount(id);
    if (!acc || acc.deleted) continue;
    if (acc.proxy) {
      const px = Object.values(db().proxies || {}).find((x) => x.url === acc.proxy);
      if (px) await unassignProxy(px.id, acc.id);
    }
    await patchAccount(id, { deleted: true, deletedAt: now, poolContainerId: '' });
    removed++;
  }
  if (removed) bus.emit('accounts', listAccounts());
  return { removed };
}

/** 外部使用标记（2026-12-14 用户裁决）：导出交付的号标 external 从系统视野抽走——
 * 不进列表/不参与批量、母号拉子号、自动分配、巡检清理（全走 listAccounts 默认过滤）。
 * 与 deleted 不同：号没死、记录留档，专属「外部」视图可查可拉回（on=false）。
 * 纯标记——不碰窗口/会话/代理绑定/池归属（拉回时原样回来）。 */
export async function markAccountsExternal(ids = [], { on = true, by = 'manual' } = {}) {
  let marked = 0;
  const now = Date.now();
  for (const id of ids) {
    const acc = getAccount(id);
    if (!acc || acc.deleted || Boolean(acc.external) === on) continue;
    await patchAccount(id, { external: on, externalAt: on ? now : 0, externalBy: on ? String(by || '').slice(0, 40) : '' });
    marked++;
  }
  if (marked) bus.emit('accounts', listAccounts());
  return { marked };
}

/** 软删恢复：清标记回列表（API 兜底，UI 暂无入口） */
export async function restoreAccounts(ids = []) {
  let restored = 0;
  for (const id of ids) {
    const acc = getAccount(id);
    if (!acc?.deleted) continue;
    await patchAccount(id, { deleted: false, deletedAt: 0 });
    restored++;
  }
  if (restored) bus.emit('accounts', listAccounts());
  return { restored };
}

/* ------------------------------------------------------------------ *
 * 代理池：批量导入 socks5/http 代理，1:1  sticky 分配给账号
 *
 * 设计约束（Google 反关联场景）：
 *   - 1:1 独占：一个代理同时只能分配给一个账号。多号共用同一出口 IP
 *     等于主动告诉 Google 这些号是同一个人的，比直连更糟。
 *   - sticky：已分配关系不随分配操作变动，账号掉线/换 IP 需求走手动解绑。
 *   - 分配 = 把代理串写进 acc.proxy + 池里记 assignedTo，两步在同一锁内完成，
 *     启动链路（planProxy / 指纹对齐）不需要任何改动。
 *   - 删除账号 → 代理自动回池（见 removeAccounts）；从池删除已分配代理 →
 *     账号 proxy 字段同时清空，不留悬空引用。
 * ------------------------------------------------------------------ */

/** 规范化 key：同一条代理的不同写法归一为同一 id（host/scheme 小写，默认 http 显式化） */
export function canonProxyKey(parsed) {
  if (!parsed) return '';
  const auth = parsed.username ? `${parsed.username}:${parsed.password || ''}@` : '';
  return `${String(parsed.protocol || 'http').toLowerCase()}://${auth}${String(parsed.host || '').toLowerCase()}:${parsed.port}`;
}

export function proxyIdFor(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
}

/** 池条目视图（对前端）：归属账号解析成 email，敏感口令只出掩码 */
export function proxyView(px, accounts) {
  // assignedTo 一律按数组规格化（1:N 时代；旧的单值字符串由 normalizeAssigned 迁移）
  const ids = normalizeAssigned(px.assignedTo);
  const emails = ids.map((id) => accounts?.[id]?.email).filter(Boolean);
  return {
    id: px.id,
    url: px.url,
    masked: px.masked,
    status: px.status || 'unchecked',
    info: px.info || null,
    assignedTo: ids,
    assignedEmail: emails[0] || '',
    assignedEmails: emails,
    assignedCount: ids.length,
    assignedAt: px.assignedAt || 0,
    addedAt: px.addedAt || 0
  };
}

/** assignedTo 规格化：旧版单值字符串 / 空 / 数组 → 统一数组 */
export function normalizeAssigned(v) {
  if (Array.isArray(v)) return v.filter(Boolean);
  return v ? [v] : [];
}

export function listProxies() {
  const d = db();
  const arr = Object.values(d.proxies || {}).map((px) => proxyView(px, d.accounts));
  arr.sort((a, b) => a.addedAt - b.addedAt);
  const used = arr.filter((x) => x.assignedCount > 0).length;
  return {
    total: arr.length,
    assigned: used,
    free: arr.length - used,
    bad: arr.filter((x) => x.status === 'fail').length,
    items: arr
  };
}

/**
 * 批量导入代理。每行一条，支持 parseProxy 认的全部写法
 * （socks5://user:pass@host:port / host:port:user:pass / user:pass@host:port ...）。
 * `#` 开头与空行跳过。重复（按 canon key）自动去重，不报错。
 */
export async function importProxies(text) {
  const lines = String(text || '').split(/\r?\n/);
  const valid = [];
  const invalid = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;
    const parsed = parseProxy(raw);
    if (!parsed || !parsed.host || !parsed.port) {
      invalid.push({ line: i + 1, text: raw.slice(0, 80), reason: '无法解析为代理（需要 host:port，可带 scheme/认证）' });
      continue;
    }
    valid.push({ line: i + 1, raw, parsed, key: canonProxyKey(parsed) });
  }

  const result = { added: 0, dupes: 0, invalid };
  await lock(async () => {
    const d = db();
    const now = Date.now();
    const seen = new Set();
    for (const v of valid) {
      const id = proxyIdFor(v.key);
      if (seen.has(id) || d.proxies[id]) {
        result.dupes++;
        continue;
      }
      seen.add(id);
      d.proxies[id] = {
        id,
        url: v.raw,
        masked: maskProxy(v.parsed) || v.raw,
        addedAt: now,
        status: 'unchecked',
        info: null,
        assignedTo: [],
        assignedAt: 0
      };
      result.added++;
    }
    if (result.added) {
      d.seq = (Number(d.seq) || 0) + 1;
      persist(d);
    }
  });
  return result;
}

/**
 * 自动分配：给没有代理的账号从池里抓空闲代理，1:1 sticky。
 * accountIds 缺省 = 全部无代理账号；池子不够时剩下的账号保持直连并列入 exhausted。
 * 同一事务内写两边，不会出现「账号写了 proxy 但池没记」的撕裂态。
 */
export async function assignProxiesFromPool({ accountIds, maxPerProxy = 1 } = {}) {
  const out = { assigned: [], exhausted: [], skipped: 0 };
  await lock(async () => {
    const d = db();
    const now = Date.now();
    // 有剩余容量的代理：已绑数 < 阈值。填满一条再取下一条（少而深的占用有利于出口分散核查）
    const avail = Object.values(d.proxies || {})
      .filter((px) => normalizeAssigned(px.assignedTo).length < maxPerProxy)
      .sort((a, b) => a.addedAt - b.addedAt);
    let targets = Object.values(d.accounts);
    if (Array.isArray(accountIds) && accountIds.length) {
      const set = new Set(accountIds);
      targets = targets.filter((a) => set.has(a.id));
    }
    targets = targets
      .filter((a) => !a.proxy)
      .sort((a, b) => a.createdAt - b.createdAt || String(a.email).localeCompare(String(b.email)));
    for (const acc of targets) {
      const px = avail.find((x) => normalizeAssigned(x.assignedTo).length < maxPerProxy);
      if (!px) {
        out.exhausted.push(acc.email);
        continue;
      }
      acc.proxy = px.url;
      acc.updatedAt = now;
      px.assignedTo = [...normalizeAssigned(px.assignedTo), acc.id];
      px.assignedAt = now;
      out.assigned.push({ accountId: acc.id, email: acc.email, proxyId: px.id, masked: px.masked });
    }
    if (out.assigned.length) {
      d.seq = (Number(d.seq) || 0) + 1;
      persist(d);
    }
  });
  if (out.assigned.length) bus.emit('accounts', listAccounts());
  return out;
}

/** 原子绑定指定代理↔账号（分配前体检流程用：检查在锁外做，绑定在锁内）；
 *  返回 false = 容量已满/对象不存在，调用方改试下一候选。 */
export async function bindProxyToAccount(proxyId, accountId, { maxPerProxy = 1 } = {}) {
  let ok = false;
  await lock(async () => {
    const d = db();
    const px = d.proxies?.[proxyId];
    const acc = d.accounts?.[accountId];
    if (!px || !acc || acc.proxy) return;
    const ids = normalizeAssigned(px.assignedTo);
    if (ids.includes(accountId)) return;
    if (ids.length >= maxPerProxy) return;
    acc.proxy = px.url;
    acc.updatedAt = Date.now();
    px.assignedTo = [...ids, accountId];
    px.assignedAt = Date.now();
    d.seq = (Number(d.seq) || 0) + 1;
    persist(d);
    ok = true;
  });
  if (ok) bus.emit('accounts', listAccounts());
  return ok;
}

/** 池容器独占绑代理（2026-12-07 池化）：挑一条完全空闲的代理绑给 pool:<poolId>。
 * 与账号绑定同锁原子；占用语义 = assignedTo 含 'pool:<poolId>'，
 * 账号分配侧 normalizeAssigned 看到非空自然跳过，天然互斥。 */
export async function bindProxyToPool(poolId) {
  let out = null;
  await lock(async () => {
    const d = db();
    const occupant = `pool:${poolId}`;
    // 已绑过直接复用（幂等）
    for (const px of Object.values(d.proxies || {})) {
      if (normalizeAssigned(px.assignedTo).includes(occupant)) {
        out = { id: px.id, url: px.url, reused: true };
        return;
      }
    }
    // 挑完全空闲的（status 不限——容器创建后协议调用会自然暴露死活，这里不预体检）
    const free = Object.values(d.proxies || {}).find((px) => normalizeAssigned(px.assignedTo).length === 0);
    if (!free) return;
    free.assignedTo = [occupant];
    free.assignedAt = Date.now();
    d.seq = (Number(d.seq) || 0) + 1;
    persist(d);
    out = { id: free.id, url: free.url, reused: false };
  });
  return out;
}

/** 解绑池容器代理（删容器/建窗失败回滚） */
export async function unbindProxyFromPool(poolId) {
  let changed = false;
  await lock(async () => {
    const d = db();
    const occupant = `pool:${poolId}`;
    for (const px of Object.values(d.proxies || {})) {
      const ids = normalizeAssigned(px.assignedTo);
      if (ids.includes(occupant)) {
        px.assignedTo = ids.filter((x) => x !== occupant);
        if (!px.assignedTo.length) px.assignedAt = 0;
        persist(d);
        changed = true;
      }
    }
  });
  return changed;
}

/** 手动解绑：accountId 缺省 = 全部解绑；1:N 时代按账号逐对解除 */
export async function unassignProxy(proxyId, accountId = '') {
  let changed = false;
  await lock(async () => {
    const d = db();
    const px = d.proxies?.[proxyId];
    if (!px) return;
    const ids = normalizeAssigned(px.assignedTo);
    const targets = accountId ? ids.filter((x) => x === accountId) : ids;
    if (!targets.length) return;
    for (const accId of targets) {
      const acc = d.accounts[accId];
      if (acc && acc.proxy === px.url) {
        acc.proxy = '';
        acc.updatedAt = Date.now();
      }
    }
    px.assignedTo = ids.filter((x) => !targets.includes(x));
    if (!px.assignedTo.length) px.assignedAt = 0;
    d.seq = (Number(d.seq) || 0) + 1;
    persist(d);
    changed = true;
  });
  if (changed) bus.emit('accounts', listAccounts());
  return changed;
}

/** 从池删除；已分配的代理被删时账号 proxy 同步清空（不留悬空引用） */
export async function removeProxyIds(ids) {
  let n = 0;
  await lock(async () => {
    const d = db();
    for (const id of ids) {
      const px = d.proxies?.[id];
      if (!px) continue;
      for (const accId of normalizeAssigned(px.assignedTo)) {
        const acc = d.accounts[accId];
        if (acc && acc.proxy === px.url) {
          acc.proxy = '';
          acc.updatedAt = Date.now();
        }
      }
      delete d.proxies[id];
      n++;
    }
    if (n) {
      d.seq = (Number(d.seq) || 0) + 1;
      persist(d);
    }
  });
  if (n) bus.emit('accounts', listAccounts());
  return n;
}

/** 体检结果落盘：status ok/fail + info（exitIp/country/timezone/ms/error/checkedAt） */
export async function setProxyInfo(proxyId, { status, info }) {
  await lock(async () => {
    const d = db();
    const px = d.proxies?.[proxyId];
    if (!px) return;
    px.status = status;
    px.info = info || null;
    persist(d);
  });
}

export function profileDirFor(account) {
  return ensureDir(abs(path.join(config.profilesDir, safeName(account.email || account.id))));
}

export function statePathFor(account) {
  return abs(path.join(config.statesDir, `${safeName(account.email || account.id)}.storageState.json`));
}

/**
 * 会话归属键（子号容器模型）：
 * 子号不拥有自己的浏览器窗口——它活在母号的「子号容器窗」里（master.childrenProfileId）。
 * 容器会话在 liveSessions 里的键 = `container:<parentId>`；母号/独立号 = 自身 id。
 * runner/browser/server 三侧查会话统一走这个映射，谁也别自己拼。
 */
export function sessionKeyOf(acc) {
  /* 池化路由 v2（2026-12-07 母号容器废除，用户裁决）：子号恒定以池为家——
     母号不再关联任何子号容器，container:<parentId> 旧模型整体废除。
     无池归属的子号理论上不该存在（导入自动入池+job 提交兜底），
     万一漏网回落自身独立窗——绝不回落母号容器。 */
  if (acc && acc.poolContainerId) return `pool:${acc.poolContainerId}`;
  return acc ? acc.id : '';
}

/** 账号实际出口代理原文：个人代理优先；池子号取所属池容器代理（浏览器同出口），
 * 无池归属才兼容旧母子容器模型回退母号代理。返回 '' = 无账号级出口。 */
export function effectiveProxyOf(acc) {
  if (!acc) return '';
  if (acc.proxy) return acc.proxy;
  if (acc.poolContainerId) {
    const pool = getPoolContainer(acc.poolContainerId);
    return pool?.proxy || '';
  }
  if (acc.parentId) {
    const owner = getAccount(acc.parentId);
    return owner?.proxy || '';
  }
  return '';
}


/* ---------------- 子号池容器注册表（与账号/代理同库同锁） ---------------- */

export function listPoolContainers() {
  const d = db();
  return Object.values(d.poolContainers || {}).filter((p) => p && typeof p === 'object');
}

export function getPoolContainer(poolId) {
  const d = db();
  return (d.poolContainers || {})[poolId] || null;
}

/** 新建/更新池容器记录（原子，同锁）。patch 浅合并。 */
export async function upsertPoolContainer(poolId, patch) {
  let out = null;
  await lock(async () => {
    const d = db();
    if (!d.poolContainers) d.poolContainers = {};
    const cur = d.poolContainers[poolId] || { id: poolId, createdAt: Date.now() };
    Object.assign(cur, patch, { id: poolId });
    d.poolContainers[poolId] = cur;
    persist(d);
    out = cur;
  });
  return out;
}

export async function removePoolContainer(poolId) {
  await lock(async () => {
    const d = db();
    if (d.poolContainers && d.poolContainers[poolId]) {
      delete d.poolContainers[poolId];
      persist(d);
    }
  });
}

/* ------------------------------------------------------------------ *
 * 死号统一判定（清理死号/自动清理共用同一口径）
 * 死 = 掉登录（session 失效 logged_out / RT 被吊销 unauthorized）
 *   ∪ 跳人机（screen.state=dead + 人机检测/验证码族 status）
 *   ∪ 封反重力（agy.state=banned）
 * ------------------------------------------------------------------ */
const DEAD_STATUS_SET = new Set([
  'dead', 'captcha', 'qr_challenge', 'needs_verification', 'sms_required',
  'blocked', 'suspended', 'bad_password', 'no_account', 'logged_out'
]);

/** 返回死号原因文案；非死号返回 '' */
export function deadReasonOf(acc) {
  if (!acc) return '';
  if (acc.screen?.state === 'dead') {
    return acc.screen.reason === 'manual' ? '手动标死' : `人机检测判死（${acc.screen.reason || 'dead'}）`;
  }
  const st = String(acc.status || '').toLowerCase();
  if (st === 'logged_out') return '掉登录（会话失效）';
  if (DEAD_STATUS_SET.has(st)) return `死号族状态 ${st}`;
  if (acc.agy?.state === 'banned') return '反重力封禁';
  if (acc.agy?.state === 'unauthorized') return '掉授权（refresh_token 被吊销）';
  return '';
}

export function isDeadAccount(acc) {
  return Boolean(deadReasonOf(acc));
}

/** 「已过 GCP 解锁」判据（服务端版，与前端 agyUnlockSummary.unlocked 同口径）：
 *  requestProbe.ok / unlock.state=unlocked / shell=clean 任一证明，验证门信号会扣掉。
 *  拉子号与自动拉子号共用这道闸——未测/未解锁/复核中/复核失败/不可解锁全算没过。 */
export function agyUnlockedOf(acc) {
  const agy = acc?.agy || {};
  const un = agy.unlock || {};
  const req = agy.requestProbe || {};
  const sh = agy.shell || {};
  const verifyText = `${req.error || ''} ${req.detail || ''}`.toLowerCase();
  const verifyNeeded =
    /verify your account|validation_required|further action is required|verify=/.test(verifyText) ||
    un.state === 'eligible' ||
    (un.state !== 'unlocked' && req.ok !== true && ['verify', 'manual_qr', 'manual_checking', 'unlocking', 'manual_confirmed', 'qr_failed', 'qr_unverified', 'sms_failed'].includes(sh.state));
  const banned = agy.state === 'banned' || sh.state === 'disabled';
  return !banned && (req.ok === true || (un.state === 'unlocked' && !verifyNeeded) || (sh.state === 'clean' && !verifyNeeded));
}

/** 池容器占用数 = poolContainerId 指向它的**可登录**子号数（硬容量闸门的数据源）。
 *  跳人机/死号不计入（2026-12-07 用户裁决）：跳人机=登不上去=不占真实会话槽位。
 *  判定与 runner 死号门禁同源：screen.state='dead'（含 captcha/manual）或 status='dead'。
 *  死号保持 poolContainerId 归属不变——只是不计数；复活（解除标记）后自动重新占槽。 */
export function poolOccupancy(poolId) {
  const d = db();
  return Object.values(d.accounts || {}).filter((a) => {
    if (!a || a.poolContainerId !== poolId) return false;
    if (a.screen?.state === 'dead' || a.status === 'dead') return false;
    return true;
  }).length;
}

/** 池容器总分配数（含死号）——展示层用：poolOccupancy 是有效占用，这个是名义归属 */
export function poolAssignedCount(poolId) {
  const d = db();
  return Object.values(d.accounts || {}).filter((a) => a && a.poolContainerId === poolId).length;
}

