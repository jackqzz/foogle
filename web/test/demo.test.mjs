import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startFixtureServer } from './fixture-server.mjs';

let fixture;
before(async () => { fixture = await startFixtureServer({ demo: true }); });
after(async () => { await fixture?.stop(); });

async function json(route, options) {
  const response = await fixture.request(route, options);
  assert.equal(response.status, 200, `${options?.method || 'GET'} ${route}`);
  return response.json();
}

const requestBody = (body, method = 'POST') => ({
  method,
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body)
});

test('demo serves a marked copy of the app on a requested loopback port', async (t) => {
  const distDir = await mkdtemp(path.join(tmpdir(), 'foogle-demo-dist-'));
  t.after(() => rm(distDir, { recursive: true, force: true }));
  const index = '<!doctype html><html lang="zh-CN"><body>Console</body></html>';
  await mkdir(path.join(distDir, 'assets'));
  await writeFile(path.join(distDir, 'index.html'), index);

  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise((resolve, reject) => probe.close((error) => error ? reject(error) : resolve()));
  const custom = await startFixtureServer({ distDir, demo: true, port });
  t.after(custom.stop);

  assert.equal(custom.baseUrl, `http://127.0.0.1:${port}`);
  const response = await custom.request('/app/accounts/children');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<html\b[^>]*\bdata-foogle-demo="true"/);
  assert.equal(await readFile(path.join(distDir, 'index.html'), 'utf8'), index);
});

test('demo seeds account views for every status with populated family, subscription and history details', async () => {
  const { accounts } = await json('/api/accounts');
  const { accounts: summary, statusLabels } = await json('/api/overview');
  assert.equal(accounts.length, 64);
  assert.deepEqual([summary.masters, summary.children, summary.standalone], [20, 36, 8]);
  assert.ok(accounts.every(account => account.email.endsWith('@example.test')));
  assert.deepEqual([...new Set(accounts.map(account => account.status))].sort(), Object.keys(statusLabels).sort());

  const masters = accounts.filter(account => account.role === 'master');
  assert.ok(masters.some(account => account.inspect?.subscription?.state === 'none'));
  assert.ok(masters.some(account => account.agy?.state === 'banned'));
  const children = accounts.filter(account => account.role === 'child');
  assert.ok(children.some(account => !account.parentId));
  assert.ok(children.some(account => account.screen?.state === 'dead'));
  assert.ok(children.some(account => account.status === 'needs_verification'));
  assert.ok(children.some(account => account.inviteState === 'joined' && account.status === 'logged_in'));
  assert.ok(children.some(account => masters.find(master => master.id === account.parentId)?.agy?.state === 'banned'));

  const rich = masters.find(account => account.email === 'master.aurora@example.test');
  assert.ok(rich);
  const { account } = await json(`/api/accounts/${rich.id}`);
  assert.deepEqual(account.inspect.subscription.items.map(item => item.name), ['Google AI Ultra', 'YouTube Premium']);
  assert.equal(account.inspect.family.state, 'manager');
  assert.equal(account.inspect.family.sharing, 'on');
  assert.equal(account.inspect.family.full, true);
  assert.equal(account.inspect.family.memberRefs.length, 5);
  assert.ok(account.inspect.family.memberRefs.some(member => member.email === 'guest.lin@example.test'));
  assert.equal(account.inspect.family.domVerified, true);
  assert.ok(account.inspect.family.invitations.some(invite => invite.email === 'child.gray@example.test'));
  assert.equal(account.inspect.payments.state, 'open');
  assert.equal(account.containerChildren.length, 7);
  assert.ok(account.familyKicks.length > 0);
  assert.ok(account.history.some(entry => entry.ok) && account.history.some(entry => !entry.ok));
  assert.ok(account.fingerprint.screen);
  assert.equal(account.agy.quota.groups[0].buckets[0].remainingPct, 75);
  assert.equal(account.push.matrixrouter.ok, true);
  assert.equal(account.push.bykey.ok, false);
});

test('demo separates archive samples and shows account ownership and configured push targets', async () => {
  const { accounts: external } = await json('/api/accounts?external=1');
  const { accounts: deleted } = await json('/api/accounts?deleted=1');
  assert.equal(external.length, 2);
  assert.equal(deleted.length, 2);
  assert.ok(external.every(account => account.external && account.externalAt > 0));
  assert.ok(deleted.every(account => account.deletedAt > 0 && account.password === undefined));
  const { accounts } = await json('/api/accounts');
  const { users } = await json('/api/users');
  assert.deepEqual([...new Set(users.map(user => user.role))].sort(), ['admin', 'channel', 'super']);
  const { channels } = await json('/api/channels');
  assert.deepEqual(channels.map(channel => channel.accounts).sort(), [0, 2, 3]);
  assert.equal(accounts.find(account => account.email === 'child.alex@example.test').channelUserId,
    channels.find(channel => channel.email === 'channel@example.test').id);
  const { targets } = await json('/api/push/targets');
  assert.ok(targets.some(target => target.id === 'matrixrouter' && target.enabled && target.tokenSet));
  assert.ok(targets.some(target => target.id === 'bykey' && !target.enabled));
  assert.doesNotMatch(JSON.stringify(targets), /demo-admin-placeholder/);
});

test('demo includes full and unproxied pools and distinct loopback proxy states', async () => {
  const { containers } = await json('/api/pool');
  const proxies = await json('/api/proxies');
  assert.equal(containers.length, 6);
  assert.ok(containers.some(pool => pool.occupancy === pool.capacity && pool.deadCount > 0));
  assert.ok(containers.some(pool => !pool.proxyMasked && pool.occupancy > 0));
  assert.ok(containers.some(pool => pool.occupancy === 0));
  assert.equal(proxies.total, 18);
  assert.deepEqual([...new Set(proxies.items.map(proxy => proxy.status))].sort(), ['fail', 'ok', 'unchecked']);
  assert.ok(proxies.items.every(proxy => new URL(proxy.url).hostname === '127.0.0.1' && proxy.assignedCount <= 1));
  assert.ok(proxies.items.some(proxy => proxy.assignedTo[0]?.startsWith('pool:')));
  assert.ok(proxies.items.some(proxy => proxy.assignedEmails[0] === 'master.aurora@example.test'));
  assert.ok(proxies.items.some(proxy => proxy.assignedCount === 0 && proxy.status === 'ok'));
});

test('demo QR queue is seeded and protected while external operations stay disabled', async () => {
  assert.equal((await fetch(fixture.baseUrl + '/api/qr-queue')).status, 401);
  const { items, candidates, sessions, stats } = await json('/api/qr-queue');
  assert.equal(items.filter(item => item.hasQr).length, 2);
  assert.ok(items.some(item => item.state === 'manual_confirmed'));
  assert.ok(candidates.some(account => account.busy));
  assert.ok(candidates.some(account => !account.busy && account.authorized));
  assert.equal(sessions.filter(session => session.status === 'confirmed').length, 2);
  assert.ok(sessions.some(session => session.status === 'unverified'));
  assert.ok(sessions.some(session => session.status === 'failed'));
  assert.equal(stats[fixture.user.id], 1);
  const blocked = await fixture.request('/api/accounts/' + candidates[0].id + '/gcpunlock', requestBody({}));
  assert.equal(blocked.status, 403);
});

test('demo surfaces every tasks phase, log level, and overview alert', async () => {
  const { jobs } = await json('/api/jobs?accounts=1');
  const phaseCounts = {};
  for (const job of jobs) {
    const phase = job.manual ? 'manual' : job.state;
    phaseCounts[phase] = (phaseCounts[phase] || 0) + 1;
    assert.ok(job.accountEmail?.endsWith('@example.test'));
  }
  assert.deepEqual(phaseCounts, { queued: 6, running: 5, manual: 3, done: 18, review: 4, failed: 5, cancelled: 3 });
  const payments = jobs.find(job => job.manual?.kind === 'payments');
  assert.match(payments.manual.message, /90 秒内观察结果/);
  assert.equal(payments.manual.parentId, undefined);
  const batch = await json('/api/jobs?accounts=1&batch=imp-demo-dec14&step=2');
  assert.deepEqual(batch.jobs.map(job => job.qrPhase).sort(), ['qr-review', 'qr-waiting']);
  const { logs } = await json('/api/logs');
  assert.ok(logs.length >= 80);
  assert.deepEqual([...new Set(logs.map(log => log.level))].sort(), ['dim', 'error', 'info', 'ok', 'step', 'warn']);
  const { alerts, browser, runtime } = await json('/api/overview');
  assert.deepEqual(runtime, { queued: 6, active: 4, activeParallel: 2, manual: 3, done: 18, review: 4, failed: 5, waitingQr: 2, reviewingQr: 1 });
  assert.ok(browser.total > browser.alive && browser.alive > 1);
  assert.deepEqual(alerts.map(alert => alert.code).sort(), [
    'dead-accounts', 'failed-jobs', 'failed-proxies', 'full-pools', 'manual-jobs', 'review-jobs', 'reviewing-qr',
    'stale-sessions', 'unproxied-pools', 'waiting-qr'
  ]);
});

test('demo prevents external jobs and settings changes while allowing simulated manual confirmation', async () => {
  const { config } = await json('/api/config');
  assert.deepEqual(config.roxy, { baseUrl: '', apiKey: '' });
  assert.deepEqual(config.adspower, { baseUrl: '', apiKey: '' });
  assert.equal(config.sms.enabled, false);
  assert.equal(config.sms.apiKey, '');
  assert.equal(config.warmup.enabled, false);
  const { items } = await json('/api/sms/countries');
  assert.ok(items.length);

  const { jobs } = await json('/api/jobs');
  const waiting = jobs.find(job => job.manual?.parentId);
  const queued = jobs.filter(job => job.state === 'queued').map(job => job.id);
  const requests = [
    ['/api/batch', requestBody({ action: 'login', ids: [waiting.accountId] })],
    [`/api/accounts/${waiting.accountId}/launch`, requestBody({})],
    ['/api/proxies/check', requestBody({})],
    ['/api/config', requestBody({ browserMode: 'chrome' }, 'PATCH')],
    ['/api/accounts/restore', requestBody({ ids: [waiting.accountId] })],
    ['/api/push', requestBody({ ids: [waiting.accountId] })],
    ['/api/roxy/windows'],
    ['/api/sms/countries?refresh=1'],
    ['/api/sms/number', requestBody({ apiKey: 'test' })]
  ];
  for (const [route, options] of requests) {
    const response = await fixture.request(route, options);
    assert.equal(response.status, 403, route);
    assert.equal((await response.json()).ok, false);
  }

  await json(`/api/accounts/${waiting.manual.parentId}/container-jobs/${waiting.id}/answer`, requestBody({ answer: 'done' }));
  const { jobs: updated } = await json('/api/jobs');
  assert.equal(updated.find(job => job.id === waiting.id).state, 'done');
  assert.deepEqual(updated.filter(job => job.state === 'queued').map(job => job.id), queued);
  assert.equal(updated.length, jobs.length);

  const { closed } = await json('/api/stop-all', requestBody({}));
  assert.ok(closed > 0);
  const { runtime, browser } = await json('/api/overview');
  assert.equal(runtime.queued, 0);
  assert.equal(runtime.active, 0);
  assert.equal(runtime.activeParallel, 0);
  assert.equal(runtime.manual, 0);
  assert.equal(browser.alive, 0);
});
