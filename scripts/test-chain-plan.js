#!/usr/bin/env node
/**
 * 链路计划层自检：planChain / applyPlanQueue / 支付计数判定。
 *
 * 不联网、不起浏览器、不碰 data/db.json（GUGUGAGA_DB 指临时目录）。
 * planChain 住在 src/chain-plan.js —— 纯函数、不 import browser.js / playwright，
 * 所以这里 import 它不会拉起浏览器依赖；runner.js 只是 re-export 同一份实现。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  planChain,
  applyPlanQueue,
  countsAsClosed,
  paymentsStatDecision,
  normalizeCapacity,
  DEFAULT_CAPACITY,
  CHILD_ACCEPT_ACTION
} from '../src/chain-plan.js';
import { config } from '../src/config.js';

/* ---------- 临时库：绝不写 data/db.json ---------- */
const REAL_DB = path.resolve('data/db.json');
const realDbBefore = fs.existsSync(REAL_DB) ? fs.readFileSync(REAL_DB) : null;

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gugugaga-chain-'));
process.env.GUGUGAGA_DB = path.join(TMP_DIR, 'db.json');

/* runner.js 会 import browser.js，但 playwright 是懒加载（src/pw.js），不会起浏览器 */
const { ACTIONS } = await import('../src/runner.js');
const RUNNER_SRC = fs.readFileSync(new URL('../src/runner.js', import.meta.url), 'utf8');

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

/* ---------- 桩数据 ---------- */
const master = (over = {}) => ({
  id: 'm1',
  email: 'master@gmail.com',
  role: 'master',
  parentId: '',
  capacity: 5,
  inviteState: 'none',
  ...over
});
const child = (n, parentId = 'm1') => ({
  id: `c${n}`,
  email: `c${n}@gmail.com`,
  role: 'child',
  parentId,
  inviteState: 'none',
  capacity: 5
});
const kids = (n, parentId = 'm1') => Array.from({ length: n }, (_, i) => child(i + 1, parentId));
const emails = (plan) => plan.invitees.slice();

/* ---------- 1. 母号 3 子 ---------- */
check('1 母 3 子 → master / invitees 3 / enqueue 3 / truncated 0', () => {
  const plan = planChain(master(), kids(3));
  assert.equal(plan.mode, 'master');
  assert.deepEqual(emails(plan), ['c1@gmail.com', 'c2@gmail.com', 'c3@gmail.com']);
  assert.equal(plan.enqueue.length, 3);
  assert.deepEqual(
    plan.enqueue.map((i) => i.accountId),
    ['c1', 'c2', 'c3']
  );
  assert.ok(plan.enqueue.every((i) => i.action === 'familyaccept'));
  assert.equal(plan.truncated, 0);
  assert.deepEqual(plan.overflowChildren, []);
  assert.deepEqual(plan.warnings, []);
});

/* ---------- 2. 母号 6 子 + capacity 5 ---------- */
check('1 母 6 子 capacity 5 → invitees 5 / truncated 1 / overflow 1 / over_capacity', () => {
  const plan = planChain(master(), kids(6), { capacity: 5 });
  assert.equal(plan.invitees.length, 5);
  assert.deepEqual(plan.invitees, ['c1@gmail.com', 'c2@gmail.com', 'c3@gmail.com', 'c4@gmail.com', 'c5@gmail.com']);
  assert.equal(plan.truncated, 1);
  assert.deepEqual(plan.overflowChildren, ['c6@gmail.com']);
  assert.ok(
    plan.warnings.some((w) => w.code === 'over_capacity'),
    '超容量必须给 over_capacity warning，不能静默丢'
  );
  assert.equal(plan.enqueue.length, 5);
});

/* ---------- 3. 母号没有子号 ---------- */
check('母号 children 为空 → 仍是 master / invitees [] / 不抛错', () => {
  let plan;
  assert.doesNotThrow(() => {
    plan = planChain(master(), []);
  });
  assert.equal(plan.mode, 'master');
  assert.deepEqual(plan.invitees, []);
  assert.deepEqual(plan.enqueue, []);
  assert.equal(plan.truncated, 0);
  assert.deepEqual(plan.warnings, []);
  // 传 null / undefined 也不能炸
  assert.doesNotThrow(() => planChain(master(), null));
  assert.doesNotThrow(() => planChain(undefined, undefined));
  assert.equal(planChain(undefined, undefined).mode, 'solo');
});

/* ---------- 4. 子号 ---------- */
check('role:child + parentId → child / invitees [] / enqueue []', () => {
  const plan = planChain({ id: 'c1', email: 'c1@gmail.com', role: 'child', parentId: 'm1' }, []);
  assert.equal(plan.mode, 'child');
  assert.deepEqual(plan.invitees, []);
  assert.deepEqual(plan.enqueue, []);
  assert.deepEqual(plan.warnings, []);
  // 即使误传了子号（孙号）也不邀请
  const grand = planChain({ id: 'c1', email: 'c1@gmail.com', role: 'child', parentId: 'm1' }, kids(2, 'c1'));
  assert.equal(grand.mode, 'child');
  assert.deepEqual(grand.invitees, []);
});

/* ---------- 5. 独立号 ---------- */
check('standalone 无子号 → solo', () => {
  const plan = planChain({ id: 's1', email: 's1@gmail.com', role: 'standalone', parentId: '' }, []);
  assert.equal(plan.mode, 'solo');
  assert.deepEqual(plan.invitees, []);
  assert.deepEqual(plan.enqueue, []);
});

/* ---------- 6. 混入别人的子号 ---------- */
check('master 但 children 混入别家母号的子号 → 只取 parentId===account.id 的', () => {
  const mixed = [
    ...kids(2, 'm1'),
    { id: 'x1', email: 'x1@gmail.com', role: 'child', parentId: 'm2' },
    { id: 'x2', email: 'x2@gmail.com', role: 'child', parentId: 'm9' },
    { id: 'x3', email: 'x3@gmail.com', role: 'child', parentId: '' }
  ];
  const plan = planChain(master(), mixed);
  assert.deepEqual(plan.invitees, ['c1@gmail.com', 'c2@gmail.com']);
  assert.deepEqual(
    plan.enqueue.map((i) => i.accountId),
    ['c1', 'c2']
  );
});

/* ---------- 7. capacity 归一化 ---------- */
check('capacity 0 / 非法 / 负数 → 回落 5', () => {
  assert.equal(normalizeCapacity(0), DEFAULT_CAPACITY);
  assert.equal(normalizeCapacity('abc'), DEFAULT_CAPACITY);
  assert.equal(normalizeCapacity(-3), DEFAULT_CAPACITY);
  assert.equal(normalizeCapacity(null), DEFAULT_CAPACITY);
  assert.equal(normalizeCapacity(undefined), DEFAULT_CAPACITY);
  assert.equal(normalizeCapacity(NaN), DEFAULT_CAPACITY);
  assert.equal(normalizeCapacity(2), 2);
  assert.equal(normalizeCapacity('3.9'), 3);

  const p0 = planChain(master(), kids(6), { capacity: 0 });
  assert.equal(p0.invitees.length, 5);
  const pb = planChain(master(), kids(6), { capacity: 'oops' });
  assert.equal(pb.invitees.length, 5);
  // 不传 capacity 时用账号自己的 capacity，账号上的 capacity 也非法才回落 5
  assert.equal(planChain(master({ capacity: 2 }), kids(6)).invitees.length, 2);
  assert.equal(planChain(master({ capacity: 0 }), kids(6)).invitees.length, 5);
});

/* ---------- 8. 纯函数：入参不被修改 ---------- */
check('planChain 是纯函数：调用前后入参深比较一致', () => {
  const account = master({ capacity: 2 });
  const children = kids(6);
  const accountSnap = structuredClone(account);
  const childrenSnap = structuredClone(children);
  const plan = planChain(account, children, { capacity: 2 });
  assert.deepEqual(account, accountSnap);
  assert.deepEqual(children, childrenSnap);
  // 返回的计划里也不能持有入参对象引用
  plan.invitees.push('polluted@gmail.com');
  assert.deepEqual(children, childrenSnap);
});

/* ---------- 9. 幂等 / 结果独立 ---------- */
check('两次调用结果 deepEqual 但不是同一引用', () => {
  const a = planChain(master(), kids(3));
  const b = planChain(master(), kids(3));
  assert.deepEqual(a, b);
  assert.notStrictEqual(a, b);
  assert.notStrictEqual(a.invitees, b.invitees);
  assert.notStrictEqual(a.enqueue, b.enqueue);
});

/* ---------- 10. 大小写 / 去重 / 排除自己 ---------- */
check('邮箱去重大小写归一，自己不会邀请自己', () => {
  const plan = planChain(master(), [
    { id: 'c1', email: 'C1@Gmail.com', parentId: 'm1' },
    { id: 'c1b', email: 'c1@gmail.com', parentId: 'm1' },
    { id: 'c2', email: 'MASTER@gmail.com', parentId: 'm1' },
    { id: 'c3', email: 'c3@gmail.com', parentId: 'm1' }
  ]);
  assert.deepEqual(plan.invitees, ['c1@gmail.com', 'c3@gmail.com']);
  assert.deepEqual(
    plan.enqueue.map((i) => i.accountId),
    ['c1', 'c3']
  );
});

/* ---------- 11. 没邮箱的子号 ---------- */
check('没有邮箱的子号被跳过并给 child_no_email warning', () => {
  const plan = planChain(master(), [{ id: 'c9', email: '  ', parentId: 'm1' }, child(1)]);
  assert.deepEqual(plan.invitees, ['c1@gmail.com']);
  assert.ok(plan.warnings.some((w) => w.code === 'child_no_email'));
});

/* ---------- 12. 动作名进了 ACTIONS ---------- */
check("ACTIONS 含 'familyaccept'，且 handle() 有对应分派", () => {
  assert.ok(Array.isArray(ACTIONS));
  assert.ok(ACTIONS.includes('familyaccept'), `ACTIONS = ${ACTIONS.join(',')}`);
  assert.equal(CHILD_ACCEPT_ACTION, 'familyaccept');
  assert.ok(/case 'familyaccept':/.test(RUNNER_SRC), 'handle() 里缺 familyaccept 分支');
  assert.ok(/async doFamilyAccept\(/.test(RUNNER_SRC), '缺 doFamilyAccept 实现');
});

/* ---------- 13. config 新开关 ---------- */
check('config.family 新开关就位', () => {
  assert.equal(config.family.autoInviteChildren, true);
  assert.equal(config.family.autoAcceptOnChildChain, true);
  assert.equal(config.family.acceptTimeoutMs, 30000);
  // 旧键不能被改坏
  assert.equal(config.family.perAccountInviteLimit, 5);
  assert.equal(typeof config.family.detailsUrl, 'string');
});

/* ---------- 14. 控制流：enqueue 按顺序提交 ---------- */
check('applyPlanQueue 把 3 个子号按顺序提交 familyaccept', () => {
  const plan = planChain(master(), kids(3));
  const submitted = [];
  const jobs = applyPlanQueue(plan, 'm1', (payload) => {
    submitted.push(payload);
    return { id: `job-${submitted.length}` };
  });
  assert.equal(submitted.length, 3);
  assert.deepEqual(
    submitted.map((s) => s.accountId),
    ['c1', 'c2', 'c3']
  );
  assert.ok(submitted.every((s) => s.action === 'familyaccept'));
  assert.ok(submitted.every((s) => s.params.masterId === 'm1'));
  assert.deepEqual(
    jobs.map((j) => j.id),
    ['job-1', 'job-2', 'job-3']
  );
});

/* ---------- 15. 控制流：假 runner（不启浏览器） ---------- */
check('假 runner：母号链路入队的 3 条任务按序进队列', () => {
  class FakeRunner {
    constructor() {
      this.queue = [];
    }
    submit({ accountId, action, params = {} }) {
      assert.ok(ACTIONS.includes(action), `submit 收到未知动作 ${action}`);
      const job = { id: `q${this.queue.length + 1}`, accountId, action, params, state: 'queued' };
      this.queue.push(job);
      return job;
    }
    /** 与 doChainMaster 尾部同一套逻辑：plan → applyPlanQueue → submit */
    enqueueChildren(account, children) {
      const plan = planChain(account, children, { capacity: account.capacity });
      return applyPlanQueue(plan, account.id, (payload) => this.submit(payload));
    }
  }

  const runner = new FakeRunner();
  const account = master();
  runner.enqueueChildren(account, kids(3));

  assert.equal(runner.queue.length, 3);
  assert.deepEqual(
    runner.queue.map((j) => j.accountId),
    ['c1', 'c2', 'c3']
  );
  assert.ok(runner.queue.every((j) => j.action === 'familyaccept'));
  assert.ok(runner.queue.every((j) => j.params.masterId === 'm1'));
  assert.ok(runner.queue.every((j) => j.state === 'queued'));

  // 子号 / 独立号不该往队列里塞东西
  const runner2 = new FakeRunner();
  runner2.enqueueChildren({ id: 'c1', email: 'c1@gmail.com', role: 'child', parentId: 'm1' }, []);
  runner2.enqueueChildren({ id: 's1', email: 's1@gmail.com', role: 'standalone', parentId: '' }, []);
  assert.equal(runner2.queue.length, 0);
});

/* ---------- 16. 超容量时不静默丢 ---------- */
check('超容量：overflowChildren 带出来且入队只排 5 个', () => {
  const plan = planChain(master(), kids(6), { capacity: 5 });
  assert.equal(plan.enqueue.length, 5);
  assert.deepEqual(plan.overflowChildren, ['c6@gmail.com']);
  assert.deepEqual(
    plan.warnings.map((w) => w.code),
    ['over_capacity']
  );
  assert.ok(plan.warnings[0].message.includes('c6@gmail.com'), 'warning 文案要带上被漏掉的子号');
});

/* ---------- 17. 支付计数判定 ---------- */
check('countsAsClosed：只有 closed 算数', () => {
  assert.equal(countsAsClosed('closed'), true);
  assert.equal(countsAsClosed(' already_closed '), false);
  assert.equal(countsAsClosed('already_closed'), false);
  assert.equal(countsAsClosed('no_profile'), false);
  assert.equal(countsAsClosed('blocked'), false);
  assert.equal(countsAsClosed('unknown'), false);
  assert.equal(countsAsClosed(undefined), false);
  assert.equal(countsAsClosed(null), false);
});

check('paymentsClosed 只在真关闭时 +1（already_closed 重跑不涨）', () => {
  // 按 runner.doPayments 的判定顺序模拟：计数 + history
  const sim = (states) => {
    const stats = { paymentsClosed: 0 };
    const history = [];
    let statusWrites = 0;
    for (const state of states) {
      const r = { ok: ['closed', 'already_closed', 'no_profile'].includes(state), state, detail: state };
      const d = paymentsStatDecision(r);
      if (d.countClosed) stats.paymentsClosed += 1;
      if (d.statusOk) statusWrites += 1;
      history.push({ action: 'payments', ok: d.ok, detail: `${state}: ${state}` });
    }
    return { stats, history, statusWrites };
  };

  const already = sim(['already_closed']);
  assert.equal(already.stats.paymentsClosed, 0, 'already_closed 不能 +1');
  assert.equal(already.history.length, 1, 'already_closed 仍要写 history');
  assert.equal(already.statusWrites, 1, 'already_closed 仍应把状态写成 logged_in');

  assert.equal(sim(['already_closed', 'already_closed', 'already_closed']).stats.paymentsClosed, 0, '重跑三次仍是 0');
  assert.equal(sim(['closed']).stats.paymentsClosed, 1);
  assert.equal(sim(['already_closed', 'closed']).stats.paymentsClosed, 1);
  assert.equal(sim(['no_profile', 'no_profile']).stats.paymentsClosed, 0);
  assert.equal(sim(['blocked']).stats.paymentsClosed, 0);
  assert.equal(sim(['closed', 'closed']).stats.paymentsClosed, 2, '真关了两次就是两次');
  // 判定细节：statusOk / historyOnly
  assert.equal(paymentsStatDecision({ ok: true, state: 'closed' }).historyOnly, false);
  assert.equal(paymentsStatDecision({ ok: true, state: 'already_closed' }).historyOnly, true);
  assert.equal(paymentsStatDecision({ ok: false, state: 'closed' }).countClosed, false, 'ok:false 不该计数');
});

/* ---------- 18. familySent 语义没被改坏 ---------- */
check('familySent 仍按「邀请发出成功」计数，且链路内不重复加', () => {
  assert.match(RUNNER_SRC, /job\?\.params\?\.countStat !== false/, 'doFamily 缺 countStat 守卫，会和链路重复计数');
  assert.match(RUNNER_SRC, /results\.filter\(\(r\) => r\.ok\)\.length/, 'doFamily 的 sent 口径变了');
  assert.match(RUNNER_SRC, /countStat: false/, 'doChainMaster 没关掉 doFamily 内部计数');
  assert.ok(
    !/inviteState === 'joined'[\s\S]{0,120}familySent/.test(RUNNER_SRC),
    'familySent 不能被改成 joined 才 +1'
  );
});

/* ---------- 19. doChain 三分支都在 ---------- */
check('doChain 已按 mode 分流（master / child / solo 各一条路径）', () => {
  assert.match(RUNNER_SRC, /this\.doChainMaster\(/);
  assert.match(RUNNER_SRC, /this\.doChainChild\(/);
  assert.match(RUNNER_SRC, /if \(plan\.mode === 'master'\)/);
  assert.match(RUNNER_SRC, /if \(plan\.mode === 'child'\)/);
  // solo 分支保留旧口径字符串，避免 UI 文案回归
  assert.match(RUNNER_SRC, /邀请 \$\{famRes\.ok \? 'ok' : 'fail'\} \/ 支付/);
  // 母号链路里不许给子号开浏览器：doChainMaster 体内不应出现 openProfile/ensureSession
  const body = RUNNER_SRC.split('async doChainMaster(')[1]?.split('async doChainChild(')[0] || '';
  assert.ok(body.length > 0, '找不到 doChainMaster 函数体');
  assert.ok(!/ensureSession\(|openProfile\(/.test(body), 'doChainMaster 不允许给子号开浏览器');
});

/* ---------- 20. 真库没被写脏 ---------- */
check('data/db.json 未被改动', () => {
  const after = fs.existsSync(REAL_DB) ? fs.readFileSync(REAL_DB) : null;
  assert.equal(String(realDbBefore), String(after));
  assert.ok(!fs.existsSync(process.env.GUGUGAGA_DB), '临时库文件不该被创建（本测试不写库）');
});

try {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结果 */
}

console.log(`\n通过 ${pass}/${pass + fail}`);
process.exit(fail ? 1 : 0);
