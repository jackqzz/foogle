import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { dayKeyOf } from '../../src/util/day.js';
import { channelCredentials, startFixtureServer } from './fixture-server.mjs';

const adminCredentials = { email: 'staff@example.test', password: 'fixture-staff-password' };

async function withServer(t) {
  const fixture = await startFixtureServer();
  t.after(fixture.stop);
  return fixture;
}

function request(fetcher, route, method = 'GET', body) {
  return fetcher(route, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function json(fetcher, route, method = 'GET', body) {
  const response = await request(fetcher, route, method, body);
  assert.equal(response.status, 200, `${method} ${route}`);
  return response.json();
}

function assertPublicUser(user) {
  for (const key of ['password', 'passwordHash', 'passwordPlain']) {
    assert.equal(Object.hasOwn(user, key), false, key);
  }
}

test('console system pages and their APIs enforce session capabilities', async (t) => {
  const fixture = await withServer(t);
  const anonymous = (route, options) => fetch(fixture.baseUrl + route, options);
  await json(fixture.request, '/api/users', 'POST', { ...adminCredentials, role: 'admin' });
  const admin = await fixture.login(adminCredentials);
  const channel = await fixture.login(channelCredentials);
  const roles = [
    ['super', fixture, [true, true, true, true, true, true, true, true, true, true]],
    ['admin', admin, [true, true, true, false, false, true, false, false, true, true]],
    ['channel', channel, [false, true, false, false, false, false, false, false, false, true]],
  ];
  const caps = ['console', 'scan', 'usersRead', 'usersCreateSuper', 'usersCreateAdmin', 'usersCreateChannel',
    'usersRoleChange', 'usersDelete', 'usersPasswordChange', 'accountsImport'];
  const navigation = { headers: { accept: 'text/html' }, redirect: 'manual' };

  for (const [role, operator, expectedCaps] of roles) {
    const session = await json(operator.request, '/api/auth/me');
    assert.equal(session.user.id, operator.user.id);
    assert.equal(session.user.role, role);
    assertPublicUser(session.user);
    assert.deepEqual(caps.map(capability => session.caps[capability]), expectedCaps, role);
    for (const route of ['/app/users', '/app/channels']) {
      const response = await operator.request(route, navigation);
      assert.equal(response.status, role === 'channel' ? 302 : 200, `${role} ${route}`);
      if (role === 'channel') assert.equal(response.headers.get('location'), '/qrs');
    }
  }

  for (const route of ['/app/users', '/app/channels']) {
    const response = await anonymous(route, navigation);
    assert.equal(response.status, 302, route);
    assert.equal(response.headers.get('location'), '/login?next=' + encodeURIComponent(route));
  }
  for (const route of ['/api/users', '/api/channels', '/api/channels/mine']) {
    const response = await anonymous(route);
    assert.equal(response.status, 401, route);
    assert.equal((await response.json()).needLogin, true);
    assert.equal((await admin.request(route)).status, 200, route);
  }
  for (const route of ['/api/users', '/api/channels']) {
    assert.equal((await channel.request(route)).status, 403, route);
  }
  assert.deepEqual(await json(anonymous, '/api/auth/me'), { ok: true, user: null });
});

test('user changes honor role restrictions and disclose passwords only when created or reset', async (t) => {
  const fixture = await withServer(t);
  await json(fixture.request, '/api/users', 'POST', { ...adminCredentials, role: 'admin' });
  const admin = await fixture.login(adminCredentials);
  const email = 'created-channel@example.test';
  for (const role of ['super', 'admin']) {
    assert.equal((await request(admin.request, '/api/users', 'POST', { email, role })).status, 403);
  }

  const created = await json(admin.request, '/api/users', 'POST', { email, role: 'channel' });
  assert.match(created.password, /^.{8,}$/);
  assertPublicUser(created.user);
  const channel = await fixture.login({ email, password: created.password });
  const route = `/api/users/${created.user.id}`;
  assert.equal((await request(channel.request, '/api/users', 'POST', { email: 'denied@example.test', role: 'channel' })).status, 403);
  assert.equal((await request(admin.request, route, 'PATCH', { role: 'super' })).status, 403);
  assert.equal((await request(admin.request, route, 'DELETE')).status, 403);

  const reader = () => json(admin.request, '/api/users');
  const initial = await reader();
  assert.deepEqual(initial.roles.map(role => role.id), ['super', 'admin', 'channel']);
  assert.equal(initial.users.find(user => user.id === created.user.id).role, 'channel');
  initial.users.forEach(assertPublicUser);

  const resetPassword = 'fixture-reset-password';
  const reset = await json(admin.request, route, 'PATCH', { password: resetPassword });
  assert.equal(reset.password, resetPassword);
  assertPublicUser(reset.user);
  assert.deepEqual(await json(channel.request, '/api/auth/me'), { ok: true, user: null });
  const newChannelSession = await fixture.login({ email, password: resetPassword });
  assert.equal(newChannelSession.user.id, created.user.id);
  const updated = await reader();
  updated.users.forEach(assertPublicUser);
  assert.equal(JSON.stringify(updated).includes(resetPassword), false);

  const changed = await json(fixture.request, route, 'PATCH', { role: 'admin' });
  assert.equal(changed.user.role, 'admin');
  assert.equal(Object.hasOwn(changed, 'password'), false);
  assert.equal((await request(fixture.request, `/api/users/${fixture.user.id}`, 'DELETE')).status, 400);
  await json(fixture.request, route, 'DELETE');
  assert.equal((await reader()).users.some(user => user.id === created.user.id), false);
});

test('channel statistics are scoped to the signed-in channel even when a different channel is requested', async (t) => {
  const fixture = await withServer(t);
  await json(fixture.request, '/api/users', 'POST', { ...adminCredentials, role: 'admin' });
  const admin = await fixture.login(adminCredentials);
  const first = await fixture.login(channelCredentials);
  const otherCredentials = { email: 'other-stats@example.test', password: 'fixture-other-password' };
  await json(fixture.request, '/api/users', 'POST', { ...otherCredentials, role: 'channel' });
  const second = await fixture.login(otherCredentials);

  const dbPath = path.join(fixture.rootDir, 'data/db.json');
  const db = JSON.parse(await readFile(dbPath, 'utf8'));
  const account = email => Object.values(db.accounts).find(row => row.email === email);
  const kai = account('child.kai@example.test');
  const alex = account('child.alex@example.test');
  kai.channelUserId = first.user.id;
  alex.channelUserId = second.user.id;
  account('child.river@example.test').channelId = second.user.id;

  const today = Date.now();
  const previousDay = today - 2 * 24 * 60 * 60 * 1000;
  const scan = (id, row, owner, resolvedAt, status = 'confirmed') => ({
    id, accountId: row.id, email: row.email, owner, status, createdAt: resolvedAt - 1000, resolvedAt,
  });
  db.qrSessions ??= [];
  db.qrSessions.push(
    scan('fixture-first-today', kai, first.user.id, today),
    scan('fixture-first-past', kai, first.user.id, previousDay),
    scan('fixture-second-today', alex, second.user.id, today),
    scan('fixture-first-failed', kai, first.user.id, today, 'failed'),
  );
  await writeFile(dbPath, JSON.stringify(db));

  const aggregate = await json(fixture.request, '/api/channels');
  assert.deepEqual(aggregate.overview, { channels: 2, today: 2, total: 3, activeToday: 2, accounts: 3, unbound: 5 });
  assert.deepEqual(await json(fixture.request, '/api/channels/mine'), aggregate);
  assert.deepEqual(await json(admin.request, '/api/channels/mine'), aggregate);
  aggregate.channels.forEach(assertPublicUser);

  const mine = await json(first.request, `/api/channels/mine?cid=${second.user.id}`);
  assert.deepEqual(mine.channels.map(({ id, email, accounts, today, total, lastAt }) => [id, email, accounts, today, total, lastAt]),
    [[first.user.id, channelCredentials.email, 1, 1, 2, today]]);
  assert.deepEqual(mine.overview, { channels: 1, today: 1, total: 2, activeToday: 1, accounts: 1, unbound: 0 });
  const secondMine = await json(second.request, '/api/channels/mine');
  assert.deepEqual(secondMine.channels.map(channel => channel.id), [second.user.id]);
  assert.deepEqual(secondMine.overview, { channels: 1, today: 1, total: 1, activeToday: 1, accounts: 2, unbound: 0 });

  const queue = await json(first.request, '/api/qr-queue');
  assert.deepEqual(queue.channel, { id: first.user.id, email: channelCredentials.email, total: 2, today: 1, accounts: 1 });

  const delegated = await json(admin.request, `/api/qr-queue?cid=${first.user.id}`);
  for (const key of ['items', 'candidates', 'sessions', 'stats', 'channel', 'scope']) {
    assert.deepEqual(delegated[key], queue[key], key);
  }
  assert.equal(delegated.viewAs, first.user.id);
  assert.equal((await request(admin.request, `/api/accounts/${alex.id}/qr-status?cid=${first.user.id}`)).status, 403);

  const range = `/api/channels/scans?from=${dayKeyOf(previousDay)}&to=${dayKeyOf(today)}`;
  const report = await json(admin.request, range);
  assert.equal(report.tz, 'UTC+8');
  assert.equal(report.total, 3);
  const ownReport = await json(first.request, `${range}&cid=${second.user.id}`);
  assert.deepEqual(ownReport.days.map(day => day.total), [1, 0, 1]);
  assert.deepEqual(ownReport.channels.map(channel => channel.id), [first.user.id]);
  assert.equal(ownReport.total, 2);
  assert.equal(ownReport.grandTotal, 2);
});
