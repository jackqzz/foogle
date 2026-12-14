// Exercise the queue route offline without starting the server or touching the account DB.
// 2026-12-14 改制：作用域由登录账号决定（req.user），不再读 ?owner=/?cid=。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = source.indexOf("if (method === 'GET' && p === '/api/qr-queue')");
const end = source.indexOf('const mQrClaim =', start);
assert.ok(start > 0 && end > start);

const VM = {
  /* 供 slice 内代码使用的最小环境；req.user 由各用例注入 */
  vmBase: (extra) => ({
    method: 'GET', p: '/api/qr-queue', url: new URL('http://offline.test/api/qr-queue'),
    process: { cwd: () => '/offline' }, fs: { statSync: () => ({ mtimeMs: 0 }) },
    qrSessionEnsure: async () => {}, qrClaimLive: () => null,
    qrStatsSnapshot: () => ({ counts: {} }), qrSessionList: () => [],
    channelUserCanSeeAccount: () => true, channelUserSessionVisible: () => true,
    channelUserStats: () => ({}),
    QR_REFRESH_LIMIT: 3, res: {},
    sendJson: (_, status, body) => { assert.equal(status, 200); return body; },
    ...extra
  })
};
const run = (ctx) => runInNewContext(`(async () => {${source.slice(start, end)}})()`, ctx);

/* ---------- 基础：母号不展示；队列/候选/记录只含非母号 ---------- */
{
  const accounts = [
    ['m-queued', 'master', 'manual_qr'], ['m-db', 'master', 'manual_checking'],
    ['m-candidate', 'master', ''], ['c-queued', 'child', 'manual_qr'],
    ['c-db', 'child', 'manual_checking'], ['c-candidate', 'child', ''], ['solo', 'standalone', '']
  ].map(([id, role, state]) => ({ id, role, email: id + '@example.test', agy: { refreshToken: true, shell: { state } } }));
  const history = [{ accountId: 'm-candidate' }, ...Array.from({ length: 41 }, (_, i) => ({ accountId: 'c-db', id: i }))];
  const ensured = [];
  const data = await run(VM.vmBase({
    req: { user: { id: 'SUPERUSER0000000', email: 'root@x', role: 'super' } },
    listAccounts: () => accounts, getAccount: (id) => accounts.find((a) => a.id === id),
    runner: {
      jobList: () => [],
      qrQueueList: () => accounts.filter((a) => a.id.endsWith('-queued'))
        .map((a) => ({ accountId: a.id, email: a.email, shell: a.agy.shell }))
    },
    qrSessionEnsure: async (a) => { ensured.push(a.id); },
    qrSessionList: (limit) => history.slice(0, limit)
  }));
  assert.deepEqual(Array.from(data.items, (a) => a.id).sort(), ['c-db', 'c-queued']);
  assert.deepEqual(ensured.sort(), ['c-db', 'c-queued']);
  assert.deepEqual(Array.from(data.candidates, (a) => a.id).sort(), ['c-candidate', 'solo']);
  assert.deepEqual(Array.from(data.sessions, (s) => s.id), Array.from({ length: 40 }, (_, i) => i));
  assert.ok(!JSON.stringify(data.items).includes('m-'), '母号不得出现在队列');
  assert.equal(data.scope, null, '超管看全局');
  assert.equal(data.me.role, 'super');
  console.log('QR queue basic checks passed');
}

/* ---------- 渠道作用域：登录渠道账号只看「公共池 + 已归本人」 ---------- */
{
  const ME = 'ChanAcct00000001';
  const OTHER = 'ChanAcct00000002';
  const accounts = [
    // 已归别的渠道 → 本渠道页不该出现
    { id: 'bound-other', role: 'child', email: 'bo@example.test', channelUserId: OTHER, agy: { refreshToken: true, shell: { state: 'manual_qr' } } },
    // 已归本人
    { id: 'bound-mine', role: 'child', email: 'bm@example.test', channelUserId: ME, agy: { refreshToken: true, shell: { state: '' } } },
    // 公共池，本渠道应可见
    { id: 'unbound', role: 'child', email: 'ub@example.test', channelUserId: '', agy: { refreshToken: true, shell: { state: '' } } }
  ];
  const history = [
    { id: 'h-bound-other', accountId: 'bound-other', owner: OTHER },
    { id: 'h-bound-mine', accountId: 'bound-mine', owner: 'whoever' },
    { id: 'h-unbound-mine', accountId: 'unbound', owner: ME },
    { id: 'h-unbound-other', accountId: 'unbound', owner: OTHER }
  ];
  const data = await run(VM.vmBase({
    req: { user: { id: ME, email: 'chan@x', role: 'channel' } },
    listAccounts: () => accounts, getAccount: (id) => accounts.find((a) => a.id === id),
    runner: { jobList: () => [], qrQueueList: () => [] },
    qrSessionList: (limit) => history.slice(0, limit),
    /* 用真实语义的桩（与 store.js 同规则） */
    channelUserCanSeeAccount: (acc, u) => {
      const bound = String(acc?.channelUserId || '');
      return !bound || bound === u.id;
    },
    channelUserSessionVisible: (s, acc, u) => {
      const bound = String(acc?.channelUserId || '');
      if (bound === u.id) return true;
      if (bound) return false;
      return String(s?.owner || '') === u.id;
    },
    channelUserStats: () => ({ [ME]: { total: 1, today: 0, accounts: 1 } })
  }));
  const ids = [...data.items, ...data.candidates].map((a) => a.id);
  assert.ok(!ids.includes('bound-other'), '已归其它渠道的账号不该出现');
  assert.deepEqual(Array.from(data.candidates, (a) => a.id).sort(), ['bound-mine', 'unbound']);
  assert.deepEqual(Array.from(data.sessions, (s) => s.id).sort(), ['h-bound-mine', 'h-unbound-mine']);
  assert.deepEqual(JSON.parse(JSON.stringify(data.stats)), { [ME]: 1 });
  assert.equal(data.scope, ME, '渠道账号看本渠道');
  assert.equal(data.me.id, ME);
  console.log('QR queue channel scope checks passed');
}

/* ---------- 归属字段随账号一起透出 ---------- */
{
  const accounts = [
    { id: 'a1', role: 'child', email: 'a1@x', channelUserId: 'ChanAcct00000003', agy: { refreshToken: true, shell: { state: '' } } }
  ];
  const data = await run(VM.vmBase({
    req: { user: { id: 'SUPERUSER0000000', email: 'root@x', role: 'super' } },
    listAccounts: () => accounts, getAccount: (id) => accounts.find((a) => a.id === id),
    runner: { jobList: () => [], qrQueueList: () => [] }
  }));
  assert.equal(data.candidates[0].channelUserId, 'ChanAcct00000003');
  console.log('QR queue channelUserId passthrough passed');
}
