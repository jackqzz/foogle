import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import net from 'node:net';
import { liveSessions } from '../../../src/browser.js';
import { assignChildrenToPool } from '../../../src/pool.js';
import { runner } from '../../../src/runner.js';
import {
  addHistory, bindProxyToAccount, bindProxyToPool, idForEmail, importAccounts, importProxies,
  listProxies, patchAccount, sessionKeyOf, setProxyInfo, upsertPoolContainer
} from '../../../src/store.js';
import { logger } from '../../../src/util/log.js';
import { seedReadyQr } from './demo-qr.mjs';
import { seedFixtureUsers } from './system-users.mjs';

const now = Date.now();
const alpha = 'master.alpha@example.test';
const beta = 'master.beta@example.test';
const gamma = 'master.gamma@example.test';
const alex = 'child.alex@example.test';
const river = 'child.river@example.test';
const kai = 'child.kai@example.test';
const morgan = 'child.morgan@example.test';
const sam = 'independent.sam@example.test';
const firstPool = 'c001c001c001';
const secondPool = 'c002c002c002';

async function seedAccounts() {
  const groups = [
    [[alpha, beta, gamma], { role: 'master' }],
    [[alex, river], { role: 'child', parentEmail: alpha }],
    [[kai], { role: 'child', parentEmail: beta }],
    [[morgan], { role: 'child' }],
    [[sam], { role: 'standalone' }]
  ];
  for (const [emails, defaults] of groups) {
    const text = emails.map((email) => `${email}----fixture-password----recovery@example.test----JBSWY3DPEHPK3PXP`).join('\n');
    assert.equal((await importAccounts(text, defaults)).added, emails.length);
  }

  const updates = [
    [alpha, {
      label: '共享已开',
      status: 'logged_in',
      statusDetail: '登录状态已核对',
      lastLoginAt: now - 4 * 60_000,
      tags: ['共享'],
      agy: { state: 'clean', refreshToken: 'fixture-refresh-token', checkedAt: now },
      inspect: {
        checkedAt: now,
        family: {
          state: 'manager', sharing: 'on', capacity: 6, memberCount: 1, full: false, members: ['Alex'],
          memberRefs: [{ name: 'Alex', email: alex, href: 'https://example.test/family/member/g/12345' }]
        },
        payments: { state: 'open', detail: '付款资料已开' },
        subscription: {
          state: 'active',
          items: [
            { name: 'Google AI Ultra', note: '开通于 Dec 12, 2026', renew: '', source: 'one', memberSince: 'Dec 12, 2026' },
            { name: 'YouTube Premium', note: 'Family subscription', renew: 'Renews on Jan 12, 2027', source: 'subscriptions' }
          ],
          evidence: ['Renews on Jan 12, 2027'],
          detail: '2 项订阅，1 项抓到续费日期',
          checkedAt: now
        }
      }
    }],
    [beta, { label: '待核对', status: 'session_unconfirmed', statusDetail: '登录态待重新核对' }],
    [gamma, { label: '待配置', inspect: { checkedAt: now, family: { state: 'no_family' }, subscription: { state: 'none', items: [], detail: '两个来源都未发现订阅' } } }],
    [alex, { label: 'Alex', status: 'logged_in', inviteState: 'joined', lastLoginAt: now - 2 * 60_000, screen: { state: 'ok', checkedAt: now } }],
    [river, { label: 'River', status: 'dead', inviteState: 'sent', screen: { state: 'dead', reason: 'captcha', detail: '测试挑战', checkedAt: now } }],
    [kai, { label: 'Kai', status: 'needs_verification', inviteState: 'pending', statusDetail: '待人工确认' }],
    [morgan, { label: 'Morgan', status: 'pending', agy: { requestProbe: { ok: true, checkedAt: now } } }],
    [sam, { label: 'Sam', status: 'logged_out' }]
  ];
  for (const [email, patch] of updates) {
    await patchAccount(idForEmail(email), { statusAt: now - 60_000, ...patch });
  }
  await addHistory(idForEmail(alpha), { action: 'login', ok: true, detail: '登录状态已核对', ts: now - 4 * 60_000 });
}

async function seedPoolsAndProxies() {
  // A loopback socket rejects test proxy checks without reaching any outside service.
  const proxyStub = net.createServer((socket) => socket.destroy());
  proxyStub.listen(0, '127.0.0.1');
  await once(proxyStub, 'listening');
  const { port } = proxyStub.address();
  const result = await importProxies(['pool', 'master', 'failed'].map((name) => {
    return `http://fixture-${name}:fixture-proxy-password@127.0.0.1:${port}`;
  }).join('\n'));
  assert.equal(result.added, 3);
  const [poolProxy, accountProxy, failedProxy] = listProxies().items;
  const bound = await bindProxyToPool(firstPool);
  assert.equal(bound.id, poolProxy.id);
  assert.equal(await bindProxyToAccount(accountProxy.id, idForEmail(alpha)), true);

  const healthy = { ok: true, exitIp: '192.0.2.24', country: 'US', ms: 19, checkedAt: now };
  await setProxyInfo(poolProxy.id, { status: 'ok', info: healthy });
  await setProxyInfo(accountProxy.id, { status: 'ok', info: { ...healthy, exitIp: '198.51.100.25' } });
  await patchAccount(idForEmail(alpha), { proxyInfo: { ...healthy, exitIp: '198.51.100.25' } });
  await setProxyInfo(failedProxy.id, { status: 'fail', info: { ok: false, error: '测试出口不可用', checkedAt: now } });

  await upsertPoolContainer(firstPool, { name: 'pool-1', dirId: 'fixture-window-1', capacity: 2, proxy: bound.url });
  await upsertPoolContainer(secondPool, { name: 'pool-2', dirId: 'fixture-window-2', capacity: 3, proxy: '' });
  const assignments = await assignChildrenToPool([river, alex, kai, sam].map(idForEmail));
  assert.deepEqual(assignments.map((assignment) => assignment.poolId), [firstPool, firstPool, firstPool, secondPool]);
}

function addJob(id, email, action, state, { age, result = null, error = '', params = {} }) {
  const createdAt = now - age;
  const startedAt = state === 'queued' ? 0 : createdAt + 1_000;
  const endedAt = ['queued', 'running'].includes(state) ? 0 : startedAt + 2_000;
  const job = { id, accountId: idForEmail(email), action, params, state, createdAt, startedAt, endedAt, result, error };
  runner.jobs.set(id, job);
  return job;
}

function addSession(sessionKey, initiallyClosed) {
  let closed = initiallyClosed;
  const page = new EventEmitter();
  page.isClosed = () => closed;
  page.url = () => 'http://127.0.0.1/fixture';
  page.bringToFront = async () => {};
  liveSessions.set(sessionKey, {
    kind: 'roxy',
    sessionKey,
    page,
    context: {},
    close: async () => {
      closed = true;
      page.emit('close');
    }
  });
  return page;
}

function seedRuntime() {
  const key = sessionKeyOf({ poolContainerId: firstPool });
  const page = addSession(key, false);
  addSession(idForEmail(beta), true);
  addJob('000000000101', alpha, 'login', 'done', {
    age: 240_000, result: { ok: true, state: 'logged_in', detail: '登录状态已核对' },
    params: { auto: true, chain: { batch: 'imp-fixture-history', step: 0, steps: ['login', 'agauth', 'gcpunlock'] } }
  });
  addJob('000000000102', beta, 'verify', 'review', {
    age: 180_000, result: { ok: false, state: 'session_unconfirmed', detail: '登录态待重新核对' }
  });
  addJob('000000000103', river, 'login', 'failed', {
    age: 120_000, result: { ok: false, state: 'captcha', detail: '测试挑战' }, error: '测试挑战'
  });
  const parentId = idForEmail(beta);
  // Register an in-memory job only. Refresh requires a running QR task.
  if (process.env.FOOGLE_FIXTURE_ACTIVE_QR === '1') addJob('000000000106', kai, 'gcpunlock', 'running', { age: 5000 });
  const manual = addJob('000000000104', kai, 'login', 'running', { age: 60_000, params: { containerParent: parentId } });
  const queued = addJob('000000000105', alex, 'close', 'queued', { age: 30_000 });
  runner.queue.push(queued);
  runner.active = 1;
  runner.busy.add(manual.accountId);
  runner.busyContainers.add(key);
  for (let index = 0; index < Number(process.env.FOOGLE_FIXTURE_DONE_JOBS); index++) {
    addJob((0x200 + index).toString(16).padStart(12, '0'), alpha, 'close', 'done', {
      age: 15_000 - index, result: { ok: true, detail: '实例已关闭' }
    });
  }
  void runner.waitForOperator(manual, parentId, '测试工作台等待人工确认', page).then((answer) => {
    const ok = answer === 'done';
    const detail = ok ? '已确认测试工作台' : '已结束测试工作台';
    Object.assign(manual, {
      state: ok ? 'done' : answer === 'stopped' ? 'cancelled' : 'failed',
      endedAt: Date.now(),
      result: { ok, detail },
      error: ok ? '' : detail
    });
    runner.active--;
    runner.busy.delete(manual.accountId);
    runner.busyContainers.delete(key);
    runner.emit('job', manual);
    if (answer !== 'stopped') runner.pump();
  });

  logger.ok('示例登录已完成', { accountId: idForEmail(alpha), jobId: '000000000101' });
  logger.warn('示例登录等待复核', { accountId: idForEmail(beta), jobId: '000000000102' });
  logger.error('示例登录遇到人机挑战', { accountId: idForEmail(river), jobId: '000000000103' });
  logger.info('示例工作台等待人工确认', { accountId: manual.accountId, jobId: manual.id });
}

await seedAccounts();
await seedPoolsAndProxies();
await seedReadyQr(idForEmail(kai), now);
if (process.env.FOOGLE_FIXTURE_PAUSE_JOBS === '1') runner.pump = () => {};
seedRuntime();
await seedFixtureUsers();
await import('../../../src/server.js');
