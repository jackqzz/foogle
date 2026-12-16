import assert from 'node:assert/strict';
import { copyFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { channelCredentials, fixtureCredentials, startFixtureServer } from './fixture-server.mjs';

async function withServer(t) {
  const fixture = await startFixtureServer();
  t.after(fixture.stop);
  return fixture;
}

test('a phase-filtered job list can find failures outside the default recent window', async (t) => {
  const fixture = await startFixtureServer({ extraCompletedJobs: 81 });
  t.after(fixture.stop);
  const recent = await json(fixture.request, '/api/jobs');
  assert.equal(recent.jobs.some(job => job.state === 'failed'), false);
  const failed = await json(fixture.request, '/api/jobs?phase=failed&accounts=1');
  assert.deepEqual(failed.jobs.map(job => [job.state, job.accountEmail]), [['failed', 'child.river@example.test']]);
});

test('moving an already assigned child updates the displayed parent and clearing removes the email', async (t) => {
  const { request } = await withServer(t);
  const { accounts } = await json(request, '/api/accounts');
  const child = accounts.find(account => account.email === 'child.alex@example.test');
  const parent = accounts.find(account => account.email === 'master.beta@example.test');
  const edit = parentEmail => post(request, '/api/accounts/batch-edit', { ids: [child.id], set: { parentEmail } });
  const detail = () => json(request, `/api/accounts/${child.id}`);

  assert.equal(child.parentEmail, 'master.alpha@example.test');
  assert.equal((await edit(parent.email)).updated, 1);
  const moved = (await detail()).account;
  assert.equal(moved.parentId, parent.id);
  assert.equal(moved.parentEmail, parent.email);
  assert.equal((await edit('')).updated, 1);
  const cleared = (await detail()).account;
  assert.equal(cleared.parentId, '');
  assert.equal(cleared.parentEmail, '');
  assert.equal(cleared.role, 'child');
});

test('overview counts a parent inferred from a legacy link the same way as the account tree', async (t) => {
  const { request } = await withServer(t);
  const { accounts } = await json(request, '/api/accounts');
  const child = accounts.find(account => account.email === 'child.morgan@example.test');
  const parent = accounts.find(account => account.email === 'independent.sam@example.test');
  assert.equal(parent.role, 'standalone');
  await post(request, '/api/accounts/batch-edit', { ids: [child.id], set: { parentEmail: parent.email } });

  const tree = await json(request, '/api/accounts?tree=1');
  const { accounts: overview } = await json(request, '/api/overview');
  assert.ok(tree.tree.some(group => group.id === parent.id));
  assert.equal(overview.masters, 4);
  assert.equal(overview.standalone, 0);
  assert.equal(overview.unassigned, 0);
});

async function json(request, route, options) {
  const response = await request(route, options);
  assert.equal(response.status, 200, `${options?.method || 'GET'} ${route}`);
  return response.json();
}

function post(request, route, body) {
  return json(request, route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

test('serves the React console from the root and redirects previous console links', async (t) => {
  const { request } = await withServer(t);

  for (const route of ['/', '/accounts/children', '/tasks?tab=logs', '/users', '/settings']) {
    const response = await request(route);
    assert.equal(response.status, 200, route);
    assert.match(response.headers.get('content-type'), /^text\/html/);
    assert.match(await response.text(), /data-foogle-fixture/);
  }
  for (const [previous, current] of [['/app', '/'], ['/app/', '/'], ['/app/accounts/children?pool=fixture', '/accounts/children?pool=fixture']]) {
    const response = await request(previous, { redirect: 'manual' });
    assert.equal(response.status, 308);
    assert.equal(response.headers.get('location'), current);
  }

  const asset = await request('/assets/fixture.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-type'), /javascript/);
  assert.match(await asset.text(), /fixtureLoaded/);

  for (const route of ['/index.html', '/app.js', '/style.css', '/container-workbench.js', '/app/assets/fixture.js']) {
    assert.equal((await request(route)).status, 404, route);
  }
});

test('missing assets, API endpoints and QR views retain their 404 responses', async (t) => {
  const { request } = await withServer(t);

  const asset = await request('/assets/missing.js');
  assert.equal(asset.status, 404);
  assert.doesNotMatch(await asset.text(), /data-foogle-fixture/);

  const api = await request(`/api/missing`);
  assert.equal(api.status, 404);
  assert.equal((await api.json()).ok, false);

  const qr = await request(`/qr/a`);
  assert.equal(qr.status, 404);
  assert.match(await qr.text(), /账号不存在/);
});

test('the login and QR pages are available while the React build is missing', async (t) => {
  const { request, rootDir } = await withServer(t);
  await rm(path.join(rootDir, 'web/dist'), { recursive: true });
  const response = await request('/');
  assert.equal(response.status, 503);
  assert.match(await response.text(), /npm --prefix web run build/);
  assert.equal((await request('/qrs')).status, 200);
  const login = await request('/login');
  assert.equal(login.status, 200);
  assert.match(await login.text(), /href="\/login.css"/);
});

test('login uses the requested same-site page within the signed-in role', async (t) => {
  const { request } = await withServer(t);
  const signIn = (credentials, next) => post(request, '/api/auth/login', { ...credentials, next });
  assert.equal((await signIn(fixtureCredentials)).redirect, '/');
  assert.equal((await signIn(fixtureCredentials, '/app/tasks?tab=logs')).redirect, '/tasks?tab=logs');
  assert.equal((await signIn(fixtureCredentials, '/accounts/children?pool=fixture')).redirect, '/accounts/children?pool=fixture');
  assert.equal((await signIn(fixtureCredentials, '//example.test/path')).redirect, '/');
  assert.equal((await signIn(fixtureCredentials, '/api/accounts')).redirect, '/');
  assert.equal((await signIn(channelCredentials, '/settings')).redirect, '/qrs');
  assert.equal((await signIn(channelCredentials, '/qrc/laos')).redirect, '/qrc/laos');
});

test('session login protects the console and QR queue and keeps channels scoped to scanning', async (t) => {
  const { baseUrl, request, login, rootDir } = await withServer(t);
  for (const route of ['/', '/accounts/children', '/accounts/deleted', '/users', '/automation', '/channels', '/qrs', '/qrc']) {
    const response = await fetch(baseUrl + route, { headers: { accept: 'text/html' }, redirect: 'manual' });
    assert.equal(response.status, 302, route);
    assert.equal(response.headers.get('location'), '/login?next=' + encodeURIComponent(route));
  }
  for (const route of ['/assets/fixture.js', '/api/qr-queue', '/api/accounts', '/api/config',
    '/api/overview', '/api/events', '/api/export-text', '/qr/a']) {
    const response = await fetch(baseUrl + route);
    assert.equal(response.status, 401, route);
    assert.equal((await response.json()).needLogin, true);
  }
  for (const route of ['/login.css', '/login.js', '/qr-queue.css', '/qr-queue.js', '/qr-check.js']) {
    assert.equal((await fetch(baseUrl + route)).status, 200, route);
  }
  const oldBasic = 'Basic ' + Buffer.from('admin:fixture-retired-basic-password').toString('base64');
  assert.equal((await fetch(baseUrl + '/', { headers: { authorization: oldBasic } })).status, 401);
  const batch = await fetch(baseUrl + '/api/batch', { method: 'POST' });
  assert.equal(batch.status, 401);

  const channel = await login(channelCredentials);
  for (const route of ['/qrs', '/qrc', '/qrc/laos']) {
    const response = await channel.request(route);
    assert.equal(response.status, 200, route);
    assert.match(await response.text(), /<link[^>]+href="\/qr-queue\.css"/);
    assert.match(response.headers.get('content-security-policy'), /nonce-/);
  }
  assert.equal((await channel.request('/')).status, 403);
  for (const route of ['/users', '/channels', '/automation', '/api/accounts?deleted=1', '/api/push/targets']) {
    assert.equal((await channel.request(route)).status, 403, route);
  }
  assert.equal((await channel.request('/api/overview')).status, 403);
  assert.equal((await channel.request('/api/qr-queue')).status, 200);
  const { items } = await json(channel.request, '/api/qr-queue');
  assert.equal((await channel.request(`/api/accounts/${items[0].id}`)).status, 403);
  const orphanId = 'abcabc012345';
  const qrDir = path.join(rootDir, 'data', 'qr');
  await copyFile(path.join(qrDir, items[0].id + '.png'), path.join(qrDir, orphanId + '.png'));
  for (const read of [request, channel.request]) {
    assert.equal((await read(`/api/accounts/${orphanId}/qr.png`)).status, 404);
  }
  assert.deepEqual(await json(channel.request, '/api/health'), { ok: true });

  const asset = await request('/assets/fixture.js');
  assert.match(asset.headers.get('cache-control'), /private|no-store/);
  for (const options of [undefined, { method: 'PATCH' }]) {
    const { config } = await json(request, '/api/config', options);
    assert.equal(config.auth.adminPassword, '********');
    assert.equal(config.auth.password, undefined);
  }
  assert.deepEqual(await (await fetch(baseUrl + '/api/health')).json(), { ok: true });
  assert.equal((await channel.request('/api/auth/logout', { method: 'POST' })).status, 200);
  assert.equal((await channel.request('/api/qr-queue')).status, 401);
});

test('QR claims and result history use the authenticated operator', async (t) => {
  const { request, user, login, stop } = await startFixtureServer({activeQr:true});
  t.after(stop);
  const channel = await login(channelCredentials);
  const queue = request => json(request, '/api/qr-queue');
  const [item] = (await queue(request)).items;
  assert.equal(item.email, 'child.kai@example.test');
  assert.equal(item.hasQr, true);
  assert.equal(item.claimed, false);

  const url = '/api/accounts/' + item.id;
  const qrAction = (request, action, body) => request(url + '/' + action, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  assert.equal((await qrAction(request, 'qr-claim', {})).status, 409);
  const claim = await qrAction(request, 'qr-claim', { intent:'claim', owner: channel.user.id });
  assert.equal(claim.status, 200);
  const lease = await claim.json();
  assert.equal(lease.owner, user.id);
  assert.equal((await qrAction(channel.request, 'qr-claim', {intent:'claim'})).status, 403);
  assert.equal((await queue(request)).items[0].claimedByMe, true);
  assert.equal((await channel.request(url + '/qr.png')).status, 403);
  const image = await request(url + '/qr.png');
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal((await image.arrayBuffer()).byteLength > 0, true);
  assert.equal((await qrAction(request, 'qr-release', {claimId:lease.claimId})).status, 200);
  const next = await qrAction(channel.request, 'qr-claim', {intent:'claim'});
  assert.equal(next.status, 200);
  const current = (await queue(channel.request)).items[0];
  const ids = {claimId:(await next.json()).claimId, sessionId:current.sessionId};
  assert.ok(ids.sessionId && ids.claimId && ids.claimId !== lease.claimId);

  const otherCredentials = { email: 'other-channel@example.test', password: 'fixture-other-channel' };
  await post(request, '/api/users', { ...otherCredentials, role: 'channel' });
  const other = await login(otherCredentials);
  assert.deepEqual((await queue(other.request)).items, []);
  assert.equal((await qrAction(other.request, 'qr-refresh', {})).status, 403);

  assert.equal((await qrAction(channel.request, 'qr-refresh', ids)).status, 200);
  assert.equal((await queue(channel.request)).items[0].refreshRequested, true);
  assert.equal((await qrAction(channel.request, 'qr-resolve', { ...ids, action: 'fail' })).status, 200);
  const updated = await queue(channel.request);
  assert.deepEqual(updated.items, []);
  assert.ok(updated.sessions.some(session => session.accountId === item.id && session.status === 'aborted' && session.owner === channel.user.id));
});

test('overview counts effective pool use and stale sessions without exposing credentials', async (t) => {
  const { request, rootDir } = await withServer(t);
  const dbPath = path.join(rootDir, 'data/db.json');
  const before = await readFile(dbPath, 'utf8');
  const startedAt = Date.now();
  const overview = await json(request, '/api/overview');

  assert.equal(overview.ok, true);
  assert.ok(overview.generatedAt >= startedAt && overview.generatedAt <= Date.now());
  assert.deepEqual(overview.accounts, {
    total: 8,
    masters: 3,
    children: 4,
    standalone: 1,
    loggedIn: 2,
    byStatus: {
      logged_in: 2,
      session_unconfirmed: 1,
      pending: 2,
      dead: 1,
      needs_verification: 1,
      logged_out: 1
    },
    unassigned: 2,
    dead: 1
  });
  assert.equal(overview.statusLabels.logged_in, '已登录');
  assert.deepEqual(overview.runtime, { queued: 1, active: 1, activeParallel: 0, done: 1, review: 1, failed: 1, manual: 1, waitingQr: 1, reviewingQr: 0 });
  assert.deepEqual(overview.browser, { total: 2, alive: 1 });
  assert.deepEqual(overview.proxies, { total: 3, assigned: 2, free: 1, bad: 1 });
  assert.deepEqual(overview.pools, { total: 2, occupancy: 3, assigned: 4, capacity: 5, full: 1, withoutProxy: 1 });
  assert.deepEqual(
    [...overview.alerts].sort((a, b) => a.code.localeCompare(b.code)),
    [
      { code: 'dead-accounts', count: 1 },
      { code: 'failed-jobs', count: 1 },
      { code: 'failed-proxies', count: 1 },
      { code: 'full-pools', count: 1 },
      { code: 'manual-jobs', count: 1 },
      { code: 'review-jobs', count: 1 },
      { code: 'stale-sessions', count: 1 },
      { code: 'unproxied-pools', count: 1 },
      { code: 'waiting-qr', count: 1 }
    ]
  );
  assert.doesNotMatch(JSON.stringify(overview), /example\.test|fixture-(?:proxy-)?password|fixture-refresh-token|JBSWY3DPEHPK3PXP/);
  assert.equal(await readFile(dbPath, 'utf8'), before);
});

test('optional job enrichment identifies the account awaiting operator confirmation', async (t) => {
  const { request } = await withServer(t);
  const { jobs: rawJobs } = await json(request, '/api/jobs');
  const { jobs } = await json(request, '/api/jobs?accounts=1');
  const manual = jobs.find((job) => job.manual);
  const raw = rawJobs.find((job) => job.id === manual.id);

  assert.deepEqual(manual, { ...raw, accountEmail: 'child.kai@example.test', accountRole: 'child' });
  assert.equal(manual.state, 'running');
  assert.equal(manual.manual.parentId, manual.params.containerParent);
  assert.ok(manual.manual.message);
  assert.equal(raw.accountEmail, undefined);
});

test('confirming the waiting job clears the manual alert', async (t) => {
  const { request } = await withServer(t);
  const { jobs } = await json(request, '/api/jobs');
  const job = jobs.find((entry) => entry.manual);
  const confirm = await post(request, `/api/accounts/${job.manual.parentId}/container-jobs/${job.id}/answer`, { answer: 'done' });
  assert.equal(confirm.ok, true);

  const overview = await json(request, '/api/overview');
  assert.equal(overview.runtime.manual, 0);
  assert.equal(overview.alerts.some((alert) => alert.code === 'manual-jobs'), false);
});

test('import previews leave storage intact and a committed child can be assigned and closed by ID', async (t) => {
  const { request, rootDir } = await withServer(t);
  const dbPath = path.join(rootDir, 'data/db.json');
  const before = await readFile(dbPath, 'utf8');
  const email = 'new-child@example.test';
  const input = { text: `${email}----fixture-password`, defaults: { role: 'child' } };

  const preview = await post(request, '/api/accounts/import', { ...input, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.added, 1);
  assert.equal(preview.items[0].role, 'child');
  assert.equal(await readFile(dbPath, 'utf8'), before);

  const saved = await post(request, '/api/accounts/import', input);
  assert.equal(saved.added, 1);
  const list = await json(request, '/api/accounts');
  const child = list.accounts.find((row) => row.email === email);
  const master = list.accounts.find((row) => row.email === 'master.gamma@example.test');
  assert.equal(child.role, 'child');
  assert.equal(child.parentId, '');

  const association = await post(request, '/api/accounts/batch-edit', {
    ids: [child.id],
    set: { role: 'child', parentEmail: master.email }
  });
  assert.deepEqual(association, { ok: true, updated: 1, errors: [] });
  const detail = await json(request, `/api/accounts/${child.id}`);
  assert.equal(detail.account.parentId, master.id);
  assert.equal(detail.account.parentEmail, master.email);

  const queued = await post(request, '/api/batch', { ids: [child.id], action: 'close' });
  assert.equal(queued.queued, 1);
  assert.deepEqual(queued.jobs.map((job) => job.accountId), [child.id]);
  const jobs = await json(request, '/api/jobs');
  const job = jobs.jobs.find((entry) => entry.id === queued.jobs[0].id);
  assert.equal(job.state, 'done');
  assert.equal(job.result.ok, true);
});
