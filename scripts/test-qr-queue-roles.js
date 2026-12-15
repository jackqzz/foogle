// Exercise the queue route offline without starting the server or touching the account DB.
// 2026-12-14 改制：作用域由登录账号决定（req.user），不再读 ?owner=/?cid=。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = source.indexOf("if (method === 'GET' && p === '/api/qr-queue')");
const end = source.indexOf('const mQrClaim =', start);
assert.ok(start > 0 && end > start);
/* viewAsChannel 也取自真实源码（cid 视图的作用域规则），不在这里重写一份 */
const vsStart = source.indexOf('function viewAsChannel(req, url) {');
const vsEnd = source.indexOf('\n}\n', vsStart);
assert.ok(vsStart > 0 && vsEnd > vsStart, '找不到 viewAsChannel');
const VIEW_AS = source.slice(vsStart, vsEnd + 2);

const VM = {
  /* 供 slice 内代码使用的最小环境；req.user 由各用例注入 */
  vmBase: (extra) => ({
    method: 'GET', p: '/api/qr-queue', url: new URL('http://offline.test/api/qr-queue'),
    process: { cwd: () => '/offline' }, fs: { statSync: () => ({ mtimeMs: 0 }) },
    qrSessionEnsure: async () => {}, qrClaimLive: () => null, qrSessionActive:()=>null,
    channelScanDaily:()=>({total:0}), QR_REFRESH_INTERVAL_MS:300000,
    qrStatsSnapshot: () => ({ counts: {} }), qrSessionList: () => [],
    channelUserCanSeeAccount: () => true, channelUserSessionVisible: () => true,
    channelUserStats: () => ({}),
    /* viewAsChannel 依赖的 getUser：各用例按需覆盖 */
    getUser: () => null,
    QR_REFRESH_LIMIT: 3, res: {},
    sendJson: (_, status, body) => { assert.equal(status, 200); return body; },
    ...extra
  })
};
const presentation=source.slice(source.indexOf('function qrSnapshot('),source.indexOf('\n}\n',source.indexOf('function qrPresentation('))+2);
const run = (ctx) => runInNewContext(`(async () => {${VIEW_AS}\n${presentation}\n${source.slice(start, end)}})()`,
  {...ctx, runner:{qrDeliveryInfo:()=>null,...ctx.runner}});

{
  const a={id:'idle',role:'child',email:'idle@example.test',agy:{refreshToken:true}};
  const ctx=VM.vmBase({req:{user:{id:'viewer',role:'super'}},listAccounts:()=>[a],getAccount:()=>a,
    qrClaimLive:()=>({owner:'viewer',claimId:'lease1',at:Date.now(),sessionId:''}),
    runner:{jobList:()=>[],qrQueueList:()=>[]}});
  const data=await run(ctx);
  assert.equal(data.candidates[0].claimedByMe,true);
  assert.equal(data.candidates[0].claimId,'lease1');
  ctx.req.user.id='different';
  assert.ok(!(await run(ctx)).candidates[0].claimId);
}

{
  const at = Date.now()-3600000;
  const a = {id:'stale',role:'child',email:'stale@example.test',agy:{refreshToken:true,shell:{state:'manual_confirmed',checkedAt:at,qrSessionId:'old'}}};
  const session={id:'old',accountId:a.id,createdAt:at,status:'verifying',reviewAt:at};
  const ctx=VM.vmBase({req:{user:{id:'viewer',role:'super'}},listAccounts:()=>[a],getAccount:()=>a,
    qrSessionList:()=>[session],runner:{jobList:()=>[],qrQueueList:()=>[]}});
  const data=await run(ctx);
  assert.equal(data.sessions[0].status,'unverified');
  assert.equal(data.candidates[0].shellState,'qr_unverified');
  assert.equal(session.status,'verifying');
  ctx.runner.jobList=()=>[{accountId:a.id,action:'gcpunlock',state:'running'}];
  assert.equal((await run(ctx)).sessions[0].status,'verifying');
}

{
  const accounts = ['fresh','old','changing','initial'].map(id=>({id,role:'child',email:id+'@example.test',
    agy:{shell:{state:id==='initial'?'':'manual_qr',qrUrl:'hidden', refreshRequested:id==='changing'}}}));
  const data=await run(VM.vmBase({
    req:{user:{id:'viewer',role:'super'}}, listAccounts:()=>accounts, getAccount:id=>accounts.find(a=>a.id===id),
    qrClaimLive:id=>({owner:id==='fresh'?'other':'viewer',at:Date.now(),sessionId:id}),
    runner:{jobList:()=>[],qrQueueList:()=>[],qrDeliveryInfo:id=>id==='initial'?{startedAt:123}:null},
    fs:{statSync:path=>({mtimeMs:Date.now()-(path.includes('old.png')?300000:0)})}
  }));
  assert.ok(!JSON.stringify(data.items).includes('hidden'),'never expose a stale or unclaimed link');
  assert.equal(data.items.find(a=>a.id==='initial')?.deliveryStartedAt,123);
  assert.equal(data.items.find(a=>a.id==='old').expired,true);
}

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

/* ---------- cid 视图（2026-12-14 用户裁决）：管理员带 ?cid= 看到的就是该渠道本人所见的页面 ----------
 * 需求：「点击渠道 ID 时，现在是统计所有渠道的数据，应该是显示这个渠道的数据，通常需要通过
 * url 带 cid=xxx 来过滤」——cid 的作用域必须与渠道本人登录完全一致（同一套可见性规则）。 */
{
  const CH = 'ChanAcct00000009';
  const OTHER = 'ChanAcct00000008';
  const accounts = [
    { id: 'mine', role: 'child', email: 'mine@x', channelUserId: CH, agy: { refreshToken: true, shell: { state: '' } } },
    { id: 'others', role: 'child', email: 'others@x', channelUserId: OTHER, agy: { refreshToken: true, shell: { state: '' } } },
    { id: 'pool', role: 'child', email: 'pool@x', agy: { refreshToken: true, shell: { state: '' } } }
  ];
  const base = {
    listAccounts: () => accounts, getAccount: (id) => accounts.find((a) => a.id === id),
    runner: { jobList: () => [], qrQueueList: () => [] },
    getUser: (id) => (id === CH ? { id: CH, email: 'chan9@x.test', role: 'channel' } : null),
    /* 与 store.js 同语义：非渠道身份（null）= 全可见 */
    channelUserCanSeeAccount: (acc, u) => {
      if (!u || u.role !== 'channel') return true;
      const bound = String(acc?.channelUserId || '');
      return !bound || bound === u.id;
    },
    channelUserSessionVisible: () => false,
    channelUserStats: () => ({ [CH]: { total: 3, today: 1, accounts: 2 } })
  };
  const asAdmin = (search) => run(VM.vmBase({
    ...base,
    req: { user: { id: 'SUPERUSER0000000', email: 'root@x', role: 'super' } },
    url: new URL('http://offline.test/api/qr-queue' + search)
  }));
  const asChannel = run(VM.vmBase({
    ...base,
    req: { user: { id: CH, email: 'chan9@x.test', role: 'channel' } },
    url: new URL('http://offline.test/api/qr-queue')
  }));

  const all = await asAdmin('');
  assert.equal(all.scope, null, '不带 cid 的管理员看全量');
  assert.equal(all.viewAs, null);
  assert.deepEqual(Array.from(all.candidates, (a) => a.id).sort(), ['mine', 'others', 'pool']);

  const cid = await asAdmin('?cid=' + CH);
  const self = await asChannel;
  assert.equal(cid.scope, CH, 'cid 视图收窄到该渠道');
  assert.equal(cid.viewAs, CH, '管理员代看要标出来（页面给「看全部渠道」）');
  assert.equal(cid.channel.email, 'chan9@x.test', '渠道徽章用该渠道的邮箱，不是管理员自己');
  assert.equal(cid.me.id, 'SUPERUSER0000000', 'me 仍是当前登录账号');
  /* 关键不变量：cid 视图 == 渠道本人登录所见 */
  assert.deepEqual(
    Array.from(cid.candidates, (a) => a.id).sort(),
    Array.from(self.candidates, (a) => a.id).sort(),
    'cid 视图的候选集必须与渠道本人一致'
  );
  assert.deepEqual(Array.from(cid.candidates, (a) => a.id).sort(), ['mine', 'pool']);
  assert.deepEqual(JSON.parse(JSON.stringify(cid.stats)), JSON.parse(JSON.stringify(self.stats)));
  assert.equal(self.viewAs, null, '渠道本人不需要「看全部渠道」');

  /* 无效 cid / 非渠道账号 → 退回全量，不静默当成某渠道 */
  const bad = await asAdmin('?cid=NOPE');
  assert.equal(bad.scope, null);
  assert.deepEqual(Array.from(bad.candidates, (a) => a.id).sort(), ['mine', 'others', 'pool']);

  /* 渠道角色带别人的 cid 无效（防越权：只能看自己） */
  const chOther = await run(VM.vmBase({
    ...base,
    req: { user: { id: CH, email: 'chan9@x.test', role: 'channel' } },
    url: new URL('http://offline.test/api/qr-queue?cid=' + OTHER)
  }));
  assert.equal(chOther.scope, CH, '渠道角色带别人的 cid 仍只看自己');
  console.log('QR queue cid view checks passed');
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
