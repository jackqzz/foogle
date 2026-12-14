#!/usr/bin/env node
/**
 * scripts/test-qr-daily.js —— 渠道扫码按日统计（UTC+8）回归。
 *
 * 守的坑：
 *   1) 日界必须按 UTC+8 算，不能跟服务器本地时区走（部署到 UTC 机器会整体偏 8h）。
 *   2) qrSessions 有 500 条上限会被裁 → 按日统计必须走独立的 db.qrDaily 累计账本。
 *   3) 老库没有 qrDaily 时读侧要能从 qrSessions 兜底聚合，且**不落盘**（dryRun 契约）。
 *   4) 渠道角色的可见性：只看自己。
 *
 * 纯 Node ESM、零依赖、不联网、不碰 data/db.json（走 GUGUGAGA_DB 临时库）。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

const day = await import(path.join(ROOT, 'src/util/day.js'));

console.log('=== A. day.js：UTC+8 日界（与宿主机时区无关） ===');

check('A1 dayKeyOf：UTC+8 的 00:00 属于当天，前一天 23:59:59.999 属于前一天', () => {
  // 2026-12-14T00:00:00+08:00 === 2026-12-13T16:00:00Z
  const midnight = Date.UTC(2026, 11, 13, 16, 0, 0, 0);
  assert.strictEqual(day.dayKeyOf(midnight), '2026-12-14');
  assert.strictEqual(day.dayKeyOf(midnight - 1), '2026-12-13');
  // 当天 23:59:59.999+08:00 === 2026-12-14T15:59:59.999Z
  assert.strictEqual(day.dayKeyOf(midnight + 86400000 - 1), '2026-12-14');
  assert.strictEqual(day.dayKeyOf(midnight + 86400000), '2026-12-15');
});

check('A2 dayStartMs/dayEndMs 与 dayKeyOf 往返一致', () => {
  for (const k of ['2026-01-01', '2026-02-28', '2026-12-31', '2024-02-29']) {
    const s = day.dayStartMs(k);
    const e = day.dayEndMs(k);
    assert.strictEqual(day.dayKeyOf(s), k, `${k} 起点回读`);
    assert.strictEqual(day.dayKeyOf(e), k, `${k} 终点回读`);
    assert.strictEqual(e - s, 86400000 - 1);
  }
});

check('A3 isDayKey 拒绝不存在的日期与畸形串', () => {
  for (const bad of ['2026-02-31', '2026-13-01', '2026-00-10', '2026-1-1', 'x', '', null, undefined, '2026-12-32']) {
    assert.strictEqual(day.isDayKey(bad), false, `应拒绝 ${JSON.stringify(bad)}`);
  }
  for (const good of ['2026-01-01', '2024-02-29', '1999-12-31']) {
    assert.strictEqual(day.isDayKey(good), true, `应接受 ${good}`);
  }
});

check('A4 dayKeyRange 含两端、升序、跨月正确', () => {
  const r = day.dayKeyRange('2026-12-30', '2027-01-02');
  assert.deepStrictEqual(r, ['2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02']);
  assert.deepStrictEqual(day.dayKeyRange('2026-12-31', '2026-12-30'), [], '倒序 → 空');
  assert.deepStrictEqual(day.dayKeyRange('bad', '2026-12-30'), [], '非法 → 空');
  assert.strictEqual(day.dayKeyRange('2026-01-01', '2026-12-31').length, 365);
});

check('A5 日界与宿主机 TZ 无关（模拟不同 TZ 下同值）', () => {
  const ts = Date.UTC(2026, 11, 13, 16, 0, 0, 0); // == 2026-12-14 00:00 UTC+8
  const before = process.env.TZ;
  try {
    for (const tz of ['UTC', 'America/New_York', 'Asia/Tokyo', 'Pacific/Kiritimati']) {
      process.env.TZ = tz;
      assert.strictEqual(day.dayKeyOf(ts), '2026-12-14', `TZ=${tz} 下日界漂移了`);
      assert.strictEqual(day.dayStartMs('2026-12-14'), ts, `TZ=${tz} 下 dayStartMs 漂移了`);
    }
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

check('A6 标签常量是 UTC+8', () => {
  assert.strictEqual(day.DAY_TZ_LABEL, 'UTC+8');
  assert.strictEqual(day.DAY_TZ_OFFSET_MIN, 480);
});

console.log('\n=== B. store：按日账本与聚合 ===');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'gg-qrdaily-'));
const DB_FILE = path.join(TMP, 'db.json');
process.env.GUGUGAGA_DB = DB_FILE;

const store = await import(path.join(ROOT, 'src/store.js'));

/** 夹具必须带 proxies / poolContainers，users 走懒初始化时也可以直接给 */
function useDb(extra = {}) {
  fs.writeFileSync(
    DB_FILE,
    JSON.stringify({ version: store.DB_VERSION, seq: 1, accounts: {}, proxies: {}, poolContainers: {}, ...extra }),
    'utf8'
  );
}
const readDb = () => JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));

const CH1 = 'Channel1AAAAAAAAA';
const CH2 = 'Channel2BBBBBBBBB';
const USERS = {
  [CH1]: { id: CH1, email: 'c1@x.com', role: 'channel', passwordHash: 'x', createdAt: 1, updatedAt: 1 },
  [CH2]: { id: CH2, email: 'c2@x.com', role: 'channel', passwordHash: 'x', createdAt: 2, updatedAt: 2 }
};

check('B1 空库：dayStartMs 口径的「今日」计数为 0，不抛错', () => {
  useDb({ users: USERS });
  const r = store.channelScanDaily({});
  assert.strictEqual(r.total, 0);
  assert.strictEqual(r.days.length, 1, '缺省只返回今天一天');
  assert.strictEqual(r.days[0].day, day.todayKey());
  assert.strictEqual(r.tz, 'UTC+8');
  /* today 是给前端快捷按钮用的 UTC+8 日键——前端绝不能拿浏览器本地时区算「今天」 */
  assert.strictEqual(r.today, day.todayKey(), '响应必须带 UTC+8 口径的 today');
});

await checkAsync('B2 confirmed 落按日账本；rejected/aborted 不记', async () => {
  useDb({ users: USERS });
  /* 造一条活动 session 再 confirmed 终局（qrSessionResolve 要求 verifying 状态） */
  const s1 = await store.qrSessionOpen({ id: 'acc1', email: 'a1@x.com' });
  await store.qrSessionClaim('acc1', CH1);
  await store.qrSessionVerifying('acc1', 'test'); // 无 sessionId：收养当前活动会话（生产首调同款）
  await store.qrSessionResolve('acc1', { sessionId: s1.id, result: 'confirmed', via: 'test' });

  const db1 = readDb();
  assert.ok(db1.qrDaily, '应写入 qrDaily 账本');
  const today = day.todayKey();
  assert.strictEqual(db1.qrDaily[today][CH1], 1, '今天的 CH1 应记 1');

  /* 再来一条 rejected —— 不该进账本 */
  const s2 = await store.qrSessionOpen({ id: 'acc2', email: 'a2@x.com' });
  await store.qrSessionClaim('acc2', CH2);
  await store.qrSessionVerifying('acc2', 'test');
  await store.qrSessionResolve('acc2', { sessionId: s2.id, result: 'rejected', via: 'test' });
  const db2 = readDb();
  assert.strictEqual(db2.qrDaily[today][CH2], undefined, 'rejected 不记账');
});

check('B3 查询：按日 + 按渠道双维度聚合，含区间合计', () => {
  const today = day.todayKey();
  const yesterday = day.dayKeyOffset(-1);
  useDb({
    users: USERS,
    qrDaily: {
      [yesterday]: { [CH1]: 3, [CH2]: 1 },
      [today]: { [CH1]: 2 }
    }
  });
  const r = store.channelScanDaily({ from: yesterday, to: today });
  assert.strictEqual(r.days.length, 2);
  assert.strictEqual(r.days[0].day, yesterday);
  assert.strictEqual(r.days[0].total, 4);
  assert.strictEqual(r.days[1].total, 2);
  assert.strictEqual(r.total, 6);
  assert.strictEqual(r.channels.length, 2);
  assert.strictEqual(r.channels.find((c) => c.id === CH1).total, 5);
  assert.strictEqual(r.channels.find((c) => c.id === CH2).total, 1);
  assert.strictEqual(r.channels.find((c) => c.id === CH1).email, 'c1@x.com', '应带可读邮箱');
});

check('B4 区间外不计：只取 from..to 内的日子', () => {
  const today = day.todayKey();
  const d3 = day.dayKeyOffset(-3);
  useDb({ users: USERS, qrDaily: { [d3]: { [CH1]: 9 }, [today]: { [CH1]: 1 } } });
  const r = store.channelScanDaily({ from: day.dayKeyOffset(-1), to: today });
  assert.strictEqual(r.total, 1, '三天前的不应计入');
  assert.strictEqual(r.grandTotal, 10, 'grandTotal 仍是全量累计');
});

check('B5 无 from/to 缺省为今天；from>to 自动交换；非法输入退化为今天', () => {
  const today = day.todayKey();
  useDb({ users: USERS, qrDaily: { [today]: { [CH1]: 1 } } });
  assert.strictEqual(store.channelScanDaily({}).total, 1);
  assert.deepStrictEqual(
    store.channelScanDaily({ from: today, to: day.dayKeyOffset(-1) }).days.map((d) => d.day),
    [day.dayKeyOffset(-1), today],
    '倒序区间应自动交换'
  );
  assert.strictEqual(store.channelScanDaily({ from: 'bad', to: 'bad' }).total, 1, '非法 → 今天');
});

check('B6 老库无 qrDaily：从 qrSessions 兜底聚合，且读侧不落盘', () => {
  const now = Date.now();
  useDb({
    users: USERS,
    qrSessions: [
      { id: 's1', accountId: 'a1', status: 'confirmed', owner: CH1, resolvedAt: now, createdAt: now },
      { id: 's2', accountId: 'a2', status: 'confirmed', owner: CH1, resolvedAt: now - 86400000, createdAt: now },
      { id: 's3', accountId: 'a3', status: 'failed', owner: CH2, resolvedAt: now, createdAt: now }
    ]
  });
  const before = fs.readFileSync(DB_FILE, 'utf8');
  const r = store.channelScanDaily({ from: day.dayKeyOffset(-1), to: day.todayKey() });
  assert.strictEqual(r.total, 2, '两天各 1 条 confirmed');
  assert.strictEqual(r.channels.length, 1, '只统计 role=channel 且 confirmed 的');
  const after = fs.readFileSync(DB_FILE, 'utf8');
  assert.strictEqual(after, before, '读侧绝不能落盘（dryRun 契约）');
  assert.ok(!readDb().qrDaily, '兜底聚合不应凭空创建 qrDaily 键');
});

check('B7 账本按天封顶，不会无限增长', () => {
  const m = {};
  for (let i = 0; i < 900; i++) m[day.dayKeyOffset(-i, day.dayStartMs('2026-12-14'))] = { [CH1]: 1 };
  useDb({ users: USERS, qrDaily: m });
  const r = store.channelScanDaily({ from: day.dayKeyOffset(-900), to: day.todayKey() });
  assert.ok(r.days.length <= 400, `单次查询最多 400 天，实际 ${r.days.length}`);
});

console.log(`\n通过 ${pass}/${pass + fail}`);
fs.rmSync(TMP, { recursive: true, force: true });
process.exit(fail ? 1 : 0);
