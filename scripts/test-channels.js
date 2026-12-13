#!/usr/bin/env node
/**
 * 渠道（channels）自检：key 形状 / 创建去重 / 备注更新 / 统计聚合 / 迁移隔离。
 * 不联网、不起浏览器、不碰 data/db.json（走 GUGUGAGA_DB 临时库）。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  makeChannelKey,
  isValidChannelKey,
  listChannels,
  getChannel,
  createChannel,
  updateChannelNote,
  removeChannel,
  channelOverview,
  bindAccountChannel,
  channelAccountVisible,
  channelSessionVisible,
  DB_VERSION
} from '../src/store.js';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gugugaga-channel-'));
const DB_FILE = path.join(TMP_DIR, 'db.json');
process.env.GUGUGAGA_DB = DB_FILE;

/** 夹具必须带 proxies / poolContainers（否则首次 loadDb 触发迁移落盘）；channels 故意不写 */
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

/* ---------- key 形状：32 位小写十六进制（新），历史 64 位继续有效 ---------- */
useDb();
check('makeChannelKey 输出 32 位小写十六进制', () => {
  const k = makeChannelKey();
  assert.strictEqual(k.length, 32);
  assert.match(k, /^[0-9a-f]{32}$/);
  assert.ok(isValidChannelKey(k));
});
check('makeChannelKey 每次不同（强随机）', () => {
  const set = new Set(Array.from({ length: 50 }, () => makeChannelKey()));
  assert.strictEqual(set.size, 50);
});
check('非法 key 被拒（长度/字符集都不对）', () => {
  for (const bad of ['', 'abc', 'A'.repeat(32), 'g'.repeat(32), '0'.repeat(31), '0'.repeat(33),
    `${'0'.repeat(31)}-`, '0'.repeat(48), '0'.repeat(63), '0'.repeat(65)]) {
    assert.ok(!isValidChannelKey(bad), `应拒绝: ${bad}`);
  }
});
check('历史 64 位 key 仍有效（向后兼容老库）', () => {
  assert.ok(isValidChannelKey('0'.repeat(64)));
  assert.ok(isValidChannelKey('abcdef0123456789'.repeat(4)));
});

/* ---------- 创建 / 列表 / 备注 ---------- */
useDb();
await checkAsync('创建渠道：自动生成 key，备注落库', async () => {
  const r = await createChannel({ note: '渠道甲' });
  assert.ok(r.channel, `创建失败: ${r.error}`);
  assert.match(r.channel.key, /^[0-9a-f]{32}$/);
  assert.strictEqual(r.channel.note, '渠道甲');
  assert.strictEqual(readDb().channels[r.channel.key].note, '渠道甲');
});

await checkAsync('创建渠道：备注超长截断到 200', async () => {
  const r = await createChannel({ note: 'x'.repeat(500) });
  assert.strictEqual(r.channel.note.length, 200);
});

await checkAsync('创建渠道：key 重复被拒', async () => {
  const k = makeChannelKey();
  const a = await createChannel({ note: 'A', key: k });
  assert.ok(a.channel);
  const b = await createChannel({ note: 'B', key: k });
  assert.ok(!b.channel);
  assert.match(b.error, /已存在/);
});

await checkAsync('创建渠道：非法 key 被拒', async () => {
  const r = await createChannel({ note: 'x', key: 'not-a-valid-key' });
  assert.ok(!r.channel);
  assert.match(r.error, /格式/);
});

await checkAsync('列表按创建时间正序，含统计字段', async () => {
  useDb();
  const a = await createChannel({ note: 'first' });
  const b = await createChannel({ note: 'second' });
  const list = listChannels();
  assert.strictEqual(list.length, 2);
  // 同毫秒创建时次级排序键是 key，故只断言集合与单调性，不锁死 note 顺序
  assert.deepStrictEqual(new Set(list.map((c) => c.note)), new Set(['first', 'second']));
  for (let i = 1; i < list.length; i++) {
    assert.ok(list[i - 1].createdAt <= list[i].createdAt, 'createdAt 应非递减');
  }
  for (const c of list) {
    assert.strictEqual(typeof c.total, 'number');
    assert.strictEqual(typeof c.today, 'number');
    assert.strictEqual(typeof c.lastAt, 'number');
    assert.strictEqual(typeof c.accounts, 'number');
  }
  assert.ok(a.channel && b.channel);
});

await checkAsync('修改备注：只改 note，其余不动', async () => {
  useDb();
  const { channel } = await createChannel({ note: '旧备注' });
  const before = readDb().channels[channel.key];
  const c = await updateChannelNote(channel.key, '新备注');
  assert.strictEqual(c.note, '新备注');
  assert.ok(c.updatedAt >= before.updatedAt);
  const after = readDb().channels[channel.key];
  assert.strictEqual(after.createdAt, before.createdAt);
  assert.strictEqual(after.key, before.key);
});

await checkAsync('修改备注：不存在的渠道返回 null', async () => {
  const c = await updateChannelNote('f'.repeat(32), 'x');
  assert.strictEqual(c, null);
});

await checkAsync('删渠道；重复删返回 false', async () => {
  useDb();
  const { channel } = await createChannel({ note: 'x' });
  assert.strictEqual(await removeChannel(channel.key), true);
  assert.strictEqual(getChannel(channel.key), null);
  assert.strictEqual(await removeChannel(channel.key), false);
});

await checkAsync('删渠道：名下账号解绑回公共池，不留孤儿 channelId', async () => {
  const k = makeChannelKey();
  useDbWithAccounts({
    a1: { id: 'a1', email: 'a1@x.com', channelId: k },
    a2: { id: 'a2', email: 'a2@x.com', channelId: '' }
  });
  await createChannel({ note: '甲', key: k });
  await removeChannel(k);
  const d = readDb();
  assert.strictEqual(d.accounts.a1.channelId, '', '删渠道后账号应解绑');
  assert.strictEqual(d.accounts.a1.channelBoundAt, 0);
  assert.strictEqual(d.accounts.a2.channelId, '');
  // 解绑后对所有渠道页重新可见
  assert.ok(channelAccountVisible(d.accounts.a1, makeChannelKey()));
});

/* ---------- 统计聚合：只认 confirmed，且 owner 必须精确等于渠道 key ---------- */
await checkAsync('统计：只算复核通过的会话，按 key 精确归属', async () => {
  const k1 = makeChannelKey();
  const k2 = makeChannelKey();
  const now = Date.now();
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);
  const today = todayStart.getTime() + 60_000;
  const yesterday = todayStart.getTime() - 3_600_000;
  useDb({
    qrSessions: [
      { id: 's1', accountId: 'a1', status: 'confirmed', owner: k1, resolvedAt: today, createdAt: today },
      { id: 's2', accountId: 'a2', status: 'confirmed', owner: k1, resolvedAt: yesterday, createdAt: yesterday },
      { id: 's3', accountId: 'a3', status: 'failed', owner: k1, resolvedAt: today, createdAt: today },
      { id: 's4', accountId: 'a4', status: 'confirmed', owner: k2, resolvedAt: today, createdAt: today },
      // 前缀相同但不相等——不能误计入
      { id: 's5', accountId: 'a5', status: 'confirmed', owner: `${k1}0`, resolvedAt: today, createdAt: today }
    ]
  });
  const a = await createChannel({ note: '甲', key: k1 });
  const b = await createChannel({ note: '乙', key: k2 });
  assert.ok(a.channel && b.channel);
  const ga = getChannel(k1);
  const gb = getChannel(k2);
  assert.strictEqual(ga.total, 2, 'k1 累计应为 2（confirmed 两条）');
  assert.strictEqual(ga.today, 1, 'k1 今日应为 1');
  assert.strictEqual(gb.total, 1);
  const ov = channelOverview();
  assert.strictEqual(ov.channels, 2);
  assert.strictEqual(ov.total, 3);
  assert.strictEqual(ov.today, 2);
  assert.strictEqual(ov.activeToday, 2);
});

await checkAsync('统计：owner 为旧身份（laos 等）不计入任何渠道', async () => {
  useDb({
    qrSessions: [{ id: 's1', accountId: 'a1', status: 'confirmed', owner: 'laos', resolvedAt: Date.now(), createdAt: Date.now() }]
  });
  const { channel } = await createChannel({ note: '甲' });
  const g = getChannel(channel.key);
  assert.strictEqual(g.total, 0);
  assert.strictEqual(channelOverview().total, 0);
});

await checkAsync('旧记录仅凭关页判定（scan_closed）不计入', async () => {
  const k = makeChannelKey();
  useDb({
    qrSessions: [
      {
        id: 's1', accountId: 'a1', status: 'confirmed', owner: k, via: 'scan_closed',
        detail: '验证页完成跳转（解锁流程走完）', resolvedAt: Date.now(), createdAt: Date.now()
      }
    ]
  });
  await createChannel({ note: '甲', key: k });
  assert.strictEqual(getChannel(k).total, 0);
});

/* ---------- 账号 ↔ 渠道绑定（操作即绑定） ---------- */
function useDbWithAccounts(accounts = {}, extra = {}) {
  useDb({ ...extra, accounts });
}

await checkAsync('绑定：未绑定账号可被渠道绑定，写入 channelId', async () => {
  const k = makeChannelKey();
  useDbWithAccounts({ a1: { id: 'a1', email: 'a1@x.com' } });
  await createChannel({ note: '甲', key: k });
  const acc = await bindAccountChannel('a1', k);
  assert.strictEqual(acc.channelId, k);
  assert.ok(acc.channelBoundAt > 0);
  assert.strictEqual(readDb().accounts.a1.channelId, k);
});

await checkAsync('绑定：已绑定本渠道不重复写（幂等）', async () => {
  const k = makeChannelKey();
  useDbWithAccounts({ a1: { id: 'a1', email: 'a1@x.com' } });
  await createChannel({ note: '甲', key: k });
  await bindAccountChannel('a1', k);
  const first = readDb().accounts.a1.channelBoundAt;
  const acc = await bindAccountChannel('a1', k);
  assert.strictEqual(acc.channelId, k);
  assert.strictEqual(readDb().accounts.a1.channelBoundAt, first);
});

await checkAsync('绑定：已绑其它渠道不会被抢（先到先得）', async () => {
  const k1 = makeChannelKey();
  const k2 = makeChannelKey();
  useDbWithAccounts({ a1: { id: 'a1', email: 'a1@x.com' } });
  await createChannel({ note: '甲', key: k1 });
  await createChannel({ note: '乙', key: k2 });
  await bindAccountChannel('a1', k1);
  const acc = await bindAccountChannel('a1', k2);
  assert.strictEqual(acc.channelId, k1, '应保持第一个渠道');
});

await checkAsync('绑定：非法 key / 不存在的渠道不写账号', async () => {
  const k = makeChannelKey();
  useDbWithAccounts({ a1: { id: 'a1', email: 'a1@x.com' } });
  assert.strictEqual(await bindAccountChannel('a1', 'bogus'), null);
  assert.strictEqual(await bindAccountChannel('a1', k), null, '渠道未创建时应拒绝');
  assert.ok(!readDb().accounts.a1.channelId);
});

await checkAsync('绑定：账号不存在返回 null', async () => {
  const k = makeChannelKey();
  useDb();
  await createChannel({ note: '甲', key: k });
  assert.strictEqual(await bindAccountChannel('nope', k), null);
});

/* ---------- 可见性判定 ---------- */
check('可见性：未带 cid 时全部可见', () => {
  const acc = { id: 'a1', channelId: makeChannelKey() };
  assert.ok(channelAccountVisible(acc, ''));
});

check('可见性：未绑定账号对所有渠道可见（公共池）', () => {
  const k = makeChannelKey();
  assert.ok(channelAccountVisible({ id: 'a1', channelId: '' }, k));
});

check('可见性：已绑本渠道可见，已绑其它渠道不可见', () => {
  const k1 = makeChannelKey();
  const k2 = makeChannelKey();
  assert.ok(channelAccountVisible({ channelId: k1 }, k1));
  assert.ok(!channelAccountVisible({ channelId: k1 }, k2));
});

check('扫码记录可见性：账号绑本渠道→记录可见；未绑定→只归扫它的渠道', () => {
  const k1 = makeChannelKey();
  const k2 = makeChannelKey();
  // 账号已绑 k1，即使这条记录是 k2 扫的，k1 也看得到（账号归属是账号级事实）
  assert.ok(channelSessionVisible({ owner: k2 }, { channelId: k1 }, k1));
  // 账号未绑：k2 扫的记录在 k1 页不可见
  assert.ok(!channelSessionVisible({ owner: k2 }, { channelId: '' }, k1));
  // 未绑：k1 自己扫的可见
  assert.ok(channelSessionVisible({ owner: k1 }, { channelId: '' }, k1));
  // 未带 cid 全可见
  assert.ok(channelSessionVisible({ owner: k2 }, { channelId: '' }, ''));
});

/* ---------- 统计：accounts 字段与未绑定计数 ---------- */
await checkAsync('统计：accounts 按绑定关系计数，未绑定计入 overview.unbound', async () => {
  const k = makeChannelKey();
  useDbWithAccounts({
    a1: { id: 'a1', email: 'a1@x.com', channelId: k },
    a2: { id: 'a2', email: 'a2@x.com', channelId: k },
    a3: { id: 'a3', email: 'a3@x.com', channelId: '' }
  });
  await createChannel({ note: '甲', key: k });
  const g = getChannel(k);
  assert.strictEqual(g.accounts, 2, '该渠道应绑定 2 个账号');
  const ov = channelOverview();
  assert.strictEqual(ov.accounts, 2);
  assert.strictEqual(ov.unbound, 1);
});

await checkAsync('统计：账号事后绑定不给渠道补记历史扫码（口径仍是 owner）', async () => {
  const k = makeChannelKey();
  const now = Date.now();
  useDbWithAccounts(
    { a1: { id: 'a1', email: 'a1@x.com' } },
    { qrSessions: [{ id: 's1', accountId: 'a1', status: 'confirmed', owner: 'laos', resolvedAt: now, createdAt: now }] }
  );
  await createChannel({ note: '甲', key: k });
  await bindAccountChannel('a1', k);
  assert.strictEqual(getChannel(k).total, 0, '内部身份扫的历史记录不应追溯计入渠道');
});

/* ---------- 迁移隔离：channels 是懒初始化，不进 migrateDb ---------- */
check('迁移不创建 channels 键（懒初始化契约）', () => {
  useDb();
  const d = readDb();
  assert.ok(!('channels' in d), '夹具不应带 channels');
  listChannels(); // 读路径不得落盘
  const after = readDb();
  assert.ok(!('channels' in after), 'listChannels 不得写入 channels 键');
});

check('渠道不存在时 getChannel 返回 null', () => {
  useDb();
  assert.strictEqual(getChannel('a'.repeat(32)), null);
});

/* ---------- 收尾 ---------- */
fs.rmSync(TMP_DIR, { recursive: true, force: true });
console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
