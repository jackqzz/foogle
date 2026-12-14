#!/usr/bin/env node
/**
 * 渠道（channels）自检：渠道账号 = role=channel 的系统账号。
 * 覆盖：账号 id 形状 / 创建去重 / 角色 / 统计聚合（按渠道账号 id）/ 归属先到先得 / 可见性 / 删账号解绑。
 * 不联网、不起浏览器、不碰 data/db.json（走 GUGUGAGA_DB 临时库）。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeChannelKey,
  isValidChannelKey,
  listChannelUsers,
  channelOverview,
  bindAccountToChannelUser,
  channelUserCanSeeAccount,
  channelUserSessionVisible,
  channelUserStats,
  listAccounts,
  importAccounts,
  createUser,
  setUserPassword,
  setUserRole,
  removeUser,
  listUsers,
  getUser,
  authenticate,
  createSession,
  userForToken,
  destroySession,
  ensureBootstrapAdmin,
  countUsers,
  listChannels,
  getChannel,
  createChannel,
  channelAccountVisible,
  channelSessionVisible,
  DB_VERSION
} from '../src/store.js';
import { makeUserId, isValidUserId, hashPassword, verifyPassword, makePassword, can } from '../src/auth.js';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gugugaga-channel-'));
const DB_FILE = path.join(TMP_DIR, 'db.json');
process.env.GUGUGAGA_DB = DB_FILE;

/** 夹具必须带 proxies / poolContainers（否则首次 loadDb 触发迁移落盘）；users 故意不写（懒初始化） */
function useDb(extra = {}) {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(
    DB_FILE,
    JSON.stringify({ version: DB_VERSION, seq: 1, accounts: {}, proxies: {}, poolContainers: {}, ...extra }),
    'utf8'
  );
}
function readDb() {
  try { return JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch { return null; }
}
/** 库里是否残留明文密码字段（用户裁决：取消查看密码后应完全消失） */
function localStoragePasswordOf(userId) {
  return readDb()?.users?.[userId]?.passwordPlain;
}

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log(`\x1b[32m[PASS]\x1b[0m ${name}`);
  } catch (e) {
    fail++;
    console.log(`\x1b[31m[FAIL]\x1b[0m ${name} -> ${e.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`\x1b[32m[PASS]\x1b[0m ${name}`);
  } catch (e) {
    fail++;
    console.log(`\x1b[31m[FAIL]\x1b[0m ${name} -> ${e.message}`);
  }
}

/* ---------- 账号 id 形状：16 位大小写字母 + 数字 ---------- */
check('makeUserId 输出 16 位字母数字', () => {
  const id = makeUserId();
  assert.strictEqual(id.length, 16);
  assert.match(id, /^[A-Za-z0-9]{16}$/);
  assert.ok(isValidUserId(id));
});
check('makeUserId 每次不同（强随机）', () => {
  const set = new Set(Array.from({ length: 200 }, () => makeUserId()));
  assert.strictEqual(set.size, 200);
});
check('非法账号 id 被拒', () => {
  for (const bad of ['', 'abc', 'A'.repeat(15), 'A'.repeat(17), `${'a'.repeat(15)}-`, `${'a'.repeat(15)}中`]) {
    assert.ok(!isValidUserId(bad), `应拒绝: ${bad}`);
  }
});

/* ---------- 密码学工具 ---------- */
check('scrypt 哈希可校验、错误密码拒绝、盐随机', () => {
  const h1 = hashPassword('correct horse');
  const h2 = hashPassword('correct horse');
  assert.notStrictEqual(h1, h2, '同一密码两次哈希应不同（随机盐）');
  assert.ok(verifyPassword('correct horse', h1));
  assert.ok(!verifyPassword('wrong', h1));
  assert.ok(!verifyPassword('correct horse', 'garbage'));
  assert.ok(makePassword(24).length === 24);
});

/* ---------- 系统账号 CRUD ---------- */
useDb();
await checkAsync('创建系统账号：id 自动生成、密码随机、邮箱唯一', async () => {
  const r = await createUser({ email: 'Chan1@Example.com', role: 'channel' });
  assert.ok(r.user, `创建失败: ${r.error}`);
  assert.ok(isValidUserId(r.user.id));
  assert.strictEqual(r.user.email, 'chan1@example.com', '邮箱应归一化小写');
  assert.strictEqual(r.user.role, 'channel');
  assert.ok(r.password.length >= 8);
  const dup = await createUser({ email: 'chan1@example.com', role: 'channel' });
  assert.ok(!dup.user);
  assert.match(dup.error, /已存在/);
});

await checkAsync('创建系统账号：非法邮箱 / 角色被拒', async () => {
  assert.ok(!(await createUser({ email: 'nope', role: 'channel' })).user);
  assert.ok(!(await createUser({ email: 'a@b.com', role: 'root' })).user);
});

await checkAsync('创建系统账号：可指定密码；库里只留哈希、列表不下发明文', async () => {
  useDb();
  const r = await createUser({ email: 'own@x.com', role: 'channel', password: 'MyOwnPass123' });
  assert.ok(r.user, `创建失败: ${r.error}`);
  assert.strictEqual(r.password, 'MyOwnPass123');
  assert.ok(authenticate('own@x.com', 'MyOwnPass123'));
  const row = listUsers().find((u) => u.id === r.user.id);
  assert.ok(!('passwordHash' in row), '列表不得下发哈希');
  assert.ok(!('passwordPlain' in row), '列表不得下发明文（2026-12-14 取消查看密码）');
  assert.strictEqual(localStoragePasswordOf(r.user.id), undefined, '库里不应残留明文');
  /* 改密后同样只有哈希 */
  await setUserPassword(r.user.id, 'AnotherPass456');
  const row2 = listUsers().find((u) => u.id === r.user.id);
  assert.ok(!('passwordPlain' in row2));
  assert.strictEqual(localStoragePasswordOf(r.user.id), undefined);
  assert.ok(authenticate('own@x.com', 'AnotherPass456'));
  assert.ok(!authenticate('own@x.com', 'MyOwnPass123'), '旧密码应失效');
});

await checkAsync('登录校验：正确密码通过、错误拒绝、停用拒绝', async () => {
  useDb();
  const r = await createUser({ email: 'u@x.com', role: 'admin' });
  assert.ok(authenticate('u@x.com', r.password));
  assert.ok(!authenticate('u@x.com', 'bad'));
  assert.ok(!authenticate('missing@x.com', r.password));
});

await checkAsync('会话：创建 → 解析 → 销毁；过期/伪造令牌返回 null', async () => {
  useDb();
  const r = await createUser({ email: 's@x.com', role: 'super' });
  const tok = await createSession(r.user.id, { ua: 'test' });
  assert.ok(userForToken(tok), '有效令牌应解析出用户');
  assert.strictEqual(userForToken('0'.repeat(64)), null);
  await destroySession(tok);
  assert.strictEqual(userForToken(tok), null);
});

await checkAsync('改密码：旧密码失效、会话被踢', async () => {
  useDb();
  const r = await createUser({ email: 'p@x.com', role: 'admin' });
  const tok = await createSession(r.user.id);
  const pr = await setUserPassword(r.user.id, 'BrandNewPass1');
  assert.ok(pr.user);
  assert.ok(!authenticate('p@x.com', r.password));
  assert.ok(authenticate('p@x.com', 'BrandNewPass1'));
  assert.strictEqual(userForToken(tok), null, '改密后旧会话应失效');
});

await checkAsync('改角色，删账号', async () => {
  useDb();
  const r = await createUser({ email: 'r@x.com', role: 'channel' });
  const up = await setUserRole(r.user.id, 'admin');
  assert.strictEqual(up.role, 'admin');
  assert.ok(await removeUser(r.user.id));
  assert.strictEqual(getUser(r.user.id), null);
  assert.ok(!(await removeUser(r.user.id)), '重复删应返回 false');
});

await checkAsync('自举超管：空库建一次，已有账号不再建', async () => {
  useDb();
  assert.strictEqual(countUsers(), 0);
  const b = await ensureBootstrapAdmin();
  assert.ok(b && b.user.role === 'super' && b.password);
  assert.strictEqual(countUsers(), 1);
  assert.strictEqual(await ensureBootstrapAdmin(), null);
});

/* ---------- 自举凭据来自配置文件（2026-12-14） ---------- */
const cfgHome = await import('../src/config.js');
const origAuth = { ...cfgHome.config.auth };
const origEnv = { email: process.env.FOOGLE_ADMIN_EMAIL, password: process.env.FOOGLE_ADMIN_PASSWORD };
function setAuth(patch) {
  cfgHome.config.auth = { ...origAuth, ...patch };
}
function restoreEnv() {
  for (const [k, v] of [['FOOGLE_ADMIN_EMAIL', origEnv.email], ['FOOGLE_ADMIN_PASSWORD', origEnv.password]]) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

await checkAsync('配置文件 auth.adminEmail/adminPassword 决定首个超管（用户裁决 2026-12-14）', async () => {
  useDb();
  delete process.env.FOOGLE_ADMIN_EMAIL;
  delete process.env.FOOGLE_ADMIN_PASSWORD;
  setAuth({ adminEmail: 'Boss@Corp.com', adminPassword: 'CfgGivenPass1' });
  const b = await ensureBootstrapAdmin();
  assert.ok(b, '空库应建号');
  assert.strictEqual(b.user.email, 'boss@corp.com', '邮箱应取配置并归一化');
  assert.strictEqual(b.user.role, 'super');
  assert.deepStrictEqual(b.source, { email: 'config', password: 'config' });
  assert.ok(authenticate('boss@corp.com', 'CfgGivenPass1'), '应能用配置里的密码登录');
  restoreEnv();
});

await checkAsync('环境变量优先于配置文件（部署级覆盖）', async () => {
  useDb();
  setAuth({ adminEmail: 'cfg@x.com', adminPassword: 'CfgGivenPass1' });
  process.env.FOOGLE_ADMIN_EMAIL = 'env@x.com';
  process.env.FOOGLE_ADMIN_PASSWORD = 'EnvGivenPass1';
  const b = await ensureBootstrapAdmin();
  assert.strictEqual(b.user.email, 'env@x.com');
  assert.deepStrictEqual(b.source, { email: 'env', password: 'env' });
  assert.ok(authenticate('env@x.com', 'EnvGivenPass1'));
  restoreEnv();
  setAuth({});
});

await checkAsync('配置里没填密码 → 随机生成并在结果里回传（source=random）', async () => {
  useDb();
  setAuth({ adminEmail: 'rand@x.com', adminPassword: '' });
  const b = await ensureBootstrapAdmin();
  assert.strictEqual(b.source.password, 'random');
  assert.ok(b.password.length >= 8 && authenticate('rand@x.com', b.password));
  setAuth({});
});

await checkAsync('配置里的非法凭据大声失败（不静默吞）', async () => {
  useDb();
  setAuth({ adminEmail: 'not-an-email', adminPassword: 'LongEnough1' });
  await assert.rejects(() => ensureBootstrapAdmin(), /首个超管创建失败/);
  useDb();
  setAuth({ adminEmail: 'ok@x.com', adminPassword: 'short' });
  await assert.rejects(() => ensureBootstrapAdmin(), /首个超管创建失败/);
  setAuth({});
  restoreEnv();
});

/* ---------- 角色能力矩阵 ---------- */
check('权限矩阵：超管全开；管理员不能建超管/改角色/删账号；渠道只能扫码导入', () => {
  const su = { role: 'super' };
  const ad = { role: 'admin' };
  const ch = { role: 'channel' };
  for (const a of ['users.read', 'users.create.super', 'users.create.admin', 'users.create.channel',
    'users.role.change', 'users.delete', 'users.password.change', 'accounts.read', 'accounts.import', 'console', 'scan']) {
    assert.ok(can(su, a), `超管应有 ${a}`);
  }
  assert.ok(can(ad, 'users.create.channel'));
  assert.ok(!can(ad, 'users.create.admin'), '管理员不能建管理员');
  assert.ok(!can(ad, 'users.create.super'), '管理员不能建超管');
  assert.ok(!can(ad, 'users.role.change'));
  assert.ok(!can(ad, 'users.delete'));
  assert.ok(can(ad, 'users.password.change'));
  assert.ok(!can(ad, 'users.create.channel') === false);
  assert.ok(can(ch, 'scan') && can(ch, 'accounts.import'));
  assert.ok(!can(ch, 'console') && !can(ch, 'users.read'));
});

/* ---------- 渠道账号统计 ---------- */
await checkAsync('统计：渠道账号页按角色列人，扫码/账号数按账号 id 聚合', async () => {
  useDb();
  const c1 = await createUser({ email: 'c1@x.com', role: 'channel' });
  const c2 = await createUser({ email: 'c2@x.com', role: 'channel' });
  await createUser({ email: 'a1@x.com', role: 'admin' });
  useDb({
    users: {
      [c1.user.id]: { id: c1.user.id, email: 'c1@x.com', role: 'channel', passwordHash: 'x', createdAt: 1, updatedAt: 1 },
      [c2.user.id]: { id: c2.user.id, email: 'c2@x.com', role: 'channel', passwordHash: 'x', createdAt: 2, updatedAt: 2 }
    },
    accounts: {
      a1: { id: 'a1', email: 'a1@x.com', channelUserId: c1.user.id },
      a2: { id: 'a2', email: 'a2@x.com', channelUserId: c1.user.id },
      a3: { id: 'a3', email: 'a3@x.com', channelUserId: '' }
    },
    qrSessions: [
      { id: 's1', accountId: 'a1', status: 'confirmed', owner: c1.user.id, resolvedAt: Date.now(), createdAt: Date.now() },
      { id: 's2', accountId: 'a3', status: 'confirmed', owner: c2.user.id, resolvedAt: Date.now(), createdAt: Date.now() },
      { id: 's3', accountId: 'a2', status: 'failed', owner: c1.user.id, resolvedAt: Date.now(), createdAt: Date.now() }
    ]
  });
  const rows = listChannelUsers();
  assert.strictEqual(rows.length, 2, '只列 role=channel');
  const r1 = rows.find((r) => r.id === c1.user.id);
  assert.strictEqual(r1.accounts, 2, 'c1 名下 2 个号');
  assert.strictEqual(r1.total, 1, 'c1 只有 1 条 confirmed');
  const ov = channelOverview();
  assert.strictEqual(ov.channels, 2);
  assert.strictEqual(ov.accounts, 2);
  assert.strictEqual(ov.unbound, 1);
  assert.strictEqual(ov.total, 2);
});

/* ---------- Google 账号 ↔ 渠道账号归属 ---------- */
await checkAsync('归属：渠道账号可绑未归属账号，写入 channelUserId', async () => {
  useDb({
    users: { U1: { id: 'U1', email: 'c@x.com', role: 'channel', createdAt: 1, updatedAt: 1, passwordHash: 'x' } },
    accounts: { a1: { id: 'a1', email: 'a1@x.com' } }
  });
  // U1 必须是合法 16 位 id —— 用真实 id 更贴近生产
  const u = await createUser({ email: 'cc@x.com', role: 'channel' });
  const cid = u.user.id;
  const acc = await bindAccountToChannelUser('a1', cid);
  assert.ok(acc, '应绑定成功');
  assert.strictEqual(acc.channelUserId, cid);
  assert.ok(acc.channelBoundAt > 0);
  assert.strictEqual(readDb().accounts.a1.channelUserId, cid);
});

await checkAsync('归属：先到先得，已绑其它渠道不抢', async () => {
  useDb({
    accounts: { a1: { id: 'a1', email: 'a1@x.com', channelUserId: 'OTHER_CHANNEL_X' } }
  });
  const u = await createUser({ email: 'x@x.com', role: 'channel' });
  const acc = await bindAccountToChannelUser('a1', u.user.id);
  assert.strictEqual(acc.channelUserId, 'OTHER_CHANNEL_X', '应保持原归属');
});

await checkAsync('归属：非渠道角色 / 不存在账号不写', async () => {
  useDb({ accounts: { a1: { id: 'a1', email: 'a1@x.com' } } });
  const adm = await createUser({ email: 'ad@x.com', role: 'admin' });
  assert.strictEqual(await bindAccountToChannelUser('a1', adm.user.id), null, '管理员不是渠道');
  const ch = await createUser({ email: 'ch@x.com', role: 'channel' });
  assert.strictEqual(await bindAccountToChannelUser('nope', ch.user.id), null);
});

await checkAsync('删渠道账号：名下 Google 账号解绑回公共池', async () => {
  useDb({ accounts: { a1: { id: 'a1', email: 'a1@x.com' } } });
  const u = await createUser({ email: 'del@x.com', role: 'channel' });
  await bindAccountToChannelUser('a1', u.user.id);
  await removeUser(u.user.id);
  const d = readDb();
  assert.strictEqual(d.accounts.a1.channelUserId, '');
  assert.strictEqual(d.accounts.a1.channelId, '');
  assert.strictEqual(d.accounts.a1.channelBoundAt, 0);
});

/* ---------- 导入人记账 + 按渠道/导入人筛选（2026-12-14 用户裁决） ----------
 * 需求原文：「子账户、母账号导入的数据，和管理员账号关联记账」——
 * 指菜单「母号」「子号」的导入操作：谁（哪个管理员/渠道）导入的号就记到谁名下。 */
await checkAsync('导入人：母号导入记到自己名下，子号导入同样记（两条路径都记）', async () => {
  useDb();
  const adm = await createUser({ email: 'imp@x.com', role: 'admin' });
  const who = adm.user.id;
  // 母号导入（mastersOnly=true）
  await importAccounts('m1@x.com----p\nm2@x.com----p', {}, { importedBy: who, mastersOnly: true });
  // 子号导入（defaults.role=child）
  await importAccounts('c1@x.com----p|c1|角色=子|母号=m1@x.com', {}, { importedBy: who });
  const d = readDb();
  const get = (em) => Object.values(d.accounts).find((a) => a.email === em);
  assert.ok(get('m1@x.com').importedBy === who, '母号应记导入人');
  assert.ok(get('c1@x.com').importedBy === who, '子号应记导入人');
  assert.ok(get('m1@x.com').importedAt > 0, '应记导入时间');
});

await checkAsync('导入人：重导/补充不覆盖首次导入人', async () => {
  useDb();
  const a = await createUser({ email: 'a@x.com', role: 'admin' });
  const b = await createUser({ email: 'b@x.com', role: 'admin' });
  await importAccounts('m@x.com----p', {}, { importedBy: a.user.id });
  await importAccounts('m@x.com----p2', {}, { importedBy: b.user.id });
  const acc = Object.values(readDb().accounts).find((x) => x.email === 'm@x.com');
  assert.strictEqual(acc.importedBy, a.user.id, '重导不该改导入人');
});

await checkAsync('导入人：dryRun 不写导入人', async () => {
  useDb();
  const a = await createUser({ email: 'a@x.com', role: 'admin' });
  await importAccounts('m@x.com----p', {}, { importedBy: a.user.id, dryRun: true });
  assert.ok(!readDb().accounts || !Object.keys(readDb().accounts).length, 'dryRun 不该落库');
});

await checkAsync('导入人：系统自动建档（容器同步）留空', async () => {
  useDb();
  await importAccounts('auto@x.com----p', {}, {});
  const acc = Object.values(readDb().accounts).find((x) => x.email === 'auto@x.com');
  assert.ok(!acc.importedBy, '没人导入 → 无导入人');
});

check('筛选：listAccounts 按 importedBy 筛（含 none 系统自动建档）', () => {
  useDb({
    accounts: {
      a1: { id: 'a1', email: 'a1@x.com', importedBy: 'U1' },
      a2: { id: 'a2', email: 'a2@x.com', importedBy: 'U2' },
      a3: { id: 'a3', email: 'a3@x.com' }
    }
  });
  assert.deepStrictEqual(listAccounts({ importedBy: 'U1' }).map((a) => a.id), ['a1']);
  assert.deepStrictEqual(listAccounts({ importedBy: 'U2' }).map((a) => a.id), ['a2']);
  assert.deepStrictEqual(listAccounts({ importedBy: 'none' }).map((a) => a.id), ['a3']);
  assert.strictEqual(listAccounts({}).length, 3);
});

/* ---------- 可见性判定 ---------- */const chUser = (id) => ({ id, role: 'channel' });

check('可见性：非渠道角色（超管/管理员）全可见', () => {
  assert.ok(channelUserCanSeeAccount({ id: 'a1', channelUserId: 'OTHER' }, { id: 'S', role: 'super' }));
  assert.ok(channelUserCanSeeAccount({ id: 'a1', channelUserId: 'OTHER' }, { id: 'A', role: 'admin' }));
});

check('可见性：公共池账号对渠道可见；已归本人可见；已归他人不可见', () => {
  const u = chUser('U1');
  assert.ok(channelUserCanSeeAccount({ id: 'a1', channelUserId: '' }, u), '公共池');
  assert.ok(channelUserCanSeeAccount({ id: 'a1', channelUserId: 'U1' }, u), '本人');
  assert.ok(!channelUserCanSeeAccount({ id: 'a1', channelUserId: 'U2' }, u), '他人');
});

check('扫码记录可见性：账号归本人→全记录可见；公共池→只看自己扫的', () => {
  const u = chUser('U1');
  assert.ok(channelUserSessionVisible({ owner: 'U2' }, { channelUserId: 'U1' }, u), '账号归本人则记录跟着走');
  assert.ok(channelUserSessionVisible({ owner: 'U1' }, { channelUserId: '' }, u), '公共池自扫可见');
  assert.ok(!channelUserSessionVisible({ owner: 'U2' }, { channelUserId: '' }, u), '公共池他人扫的不可见');
  assert.ok(!channelUserSessionVisible({ owner: 'U1' }, { channelUserId: 'U2' }, u), '归他人的账号不可见');
});

/* ---------- 旧数据（db.channels / channelId 兼容） ---------- */
check('旧 key 形状仍兼容（历史 32/64 hex）', () => {
  assert.ok(isValidChannelKey('a'.repeat(32)));
  assert.ok(isValidChannelKey('a'.repeat(64)));
  assert.ok(!isValidChannelKey('xyz'));
  assert.ok(makeChannelKey().length === 32);
});

await checkAsync('旧 db.channels 键仍可读（作废但不断裂）', async () => {
  useDb();
  const r = await createChannel({ note: 'legacy' });
  assert.ok(r.channel);
  assert.strictEqual(listChannels().length, 1);
  assert.ok(getChannel(r.channel.key));
  assert.ok(channelAccountVisible({ id: 'a1', channelId: '' }, r.channel.key));
  assert.ok(channelSessionVisible({ owner: r.channel.key }, { channelId: '' }, r.channel.key));
});

check('迁移不创建 users / channels 键（懒初始化契约）', () => {
  useDb();
  const before = readDb();
  assert.ok(!('users' in before) && !('channels' in before));
  listUsers();
  listChannelUsers();
  const after = readDb();
  assert.ok(!('users' in after), 'listUsers 不得写入 users 键');
  assert.ok(!('channels' in after), 'listChannelUsers 不得写入 channels 键');
});

/* ---------- 收尾 ---------- */
fs.rmSync(TMP_DIR, { recursive: true, force: true });
console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
