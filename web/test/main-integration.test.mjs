import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { channelCredentials, startFixtureServer } from './fixture-server.mjs';

async function withServer(t, options) {
  const fixture = await startFixtureServer(options);
  t.after(fixture.stop);
  return fixture;
}

function body(value) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) };
}

async function json(request, route, options) {
  const response = await request(route, options);
  assert.equal(response.status, 200, route);
  return response.json();
}

test('a requested import action takes precedence over automatic dispatch', async (t) => {
  const { request, rootDir } = await withServer(t, { autoImport: true });
  const input = { text: 'manual-import@example.test----fixture-password', defaults: { role: 'child' }, afterAction: 'warmup' };
  const db = path.join(rootDir, 'data/db.json');
  const initial = await readFile(db, 'utf8');
  const preview = await json(request, '/api/accounts/import', body({ ...input, dryRun: true }));
  assert.equal(preview.added, 1);
  assert.equal(preview.autoImportJobs, 0);
  assert.equal(await readFile(db, 'utf8'), initial);

  const committed = await json(request, '/api/accounts/import', body(input));
  assert.equal(committed.autoImportJobs, 0);
  assert.deepEqual(committed.importJobs, { action: 'warmup', queued: 1, skipped: 0 });
  const accounts = await json(request, '/api/accounts?q=manual-import');
  assert.ok(accounts.accounts[0].poolContainerId);
  const { jobs } = await json(request, '/api/jobs?accounts=1');
  assert.deepEqual(jobs.filter(job => job.accountEmail === 'manual-import@example.test').map(job => job.action), ['warmup']);

  const repeated = await json(request, '/api/accounts/import', body(input));
  assert.equal(repeated.added, 0);
  assert.equal(repeated.importJobs?.queued, 0);
});

test('import validates follow-up authority before writing the account', async (t) => {
  const { request, login } = await withServer(t);
  const input = { text: 'refused-import@example.test----fixture-password', defaults: { role: 'child' } };
  const invalid = await request('/api/accounts/import', body({ ...input, afterAction: 'close' }));
  assert.equal(invalid.status, 400);
  const channel = await login(channelCredentials);
  const denied = await channel.request('/api/accounts/import', body({ ...input, afterAction: 'login' }));
  assert.equal(denied.status, 403);
  const { accounts } = await json(request, '/api/accounts?q=refused-import');
  assert.deepEqual(accounts, []);
});

test('a role-scoped follow-up counts accepted rows of other roles as skipped', async (t) => {
  const { request } = await withServer(t, { autoImport: true });
  const text = JSON.stringify({ masters: [{
    email: 'import-master@example.test', password: 'fixture-password',
    children: [{ email: 'import-member@example.test', password: 'fixture-password' }]
  }] });
  const imported = await json(request, '/api/accounts/import', body({ text, defaults: { role: 'child' }, afterAction: 'warmup' }));
  assert.equal(imported.added, 2);
  assert.deepEqual(imported.importJobs, { action: 'warmup', queued: 1, skipped: 1 });
});

test('archive lists separate soft-deleted accounts from external accounts and support returning them', async (t) => {
  const { request } = await withServer(t, { autoImport: true });
  const { accounts } = await json(request, '/api/accounts');
  const child = accounts.find(account => account.email === 'child.alex@example.test');
  const external = accounts.find(account => account.email === 'child.morgan@example.test');
  const externalJob = (await json(request, `/api/accounts/${external.id}/close`, body({}))).job.id;

  const removed = await json(request, '/api/accounts/delete', body({ ids: [child.id], soft: true }));
  assert.equal(removed.soft, true);
  const exported = await json(request, `/api/export-text?ids=${external.id},missing&scope=all`);
  assert.deepEqual(exported.ids, [external.id]);
  await json(request, '/api/accounts/external', body({ ids: exported.ids, on: true, by: 'export' }));
  const trash = await json(request, '/api/accounts?deleted=1&tree=1');
  assert.equal(trash.tree, undefined);
  assert.deepEqual(trash.accounts.map(account => account.id), [child.id]);
  assert.equal(trash.accounts[0].deleted, true);
  assert.equal(trash.accounts[0].password, undefined);
  assert.ok(trash.accounts[0].deletedAt > 0);
  const archive = await json(request, '/api/accounts?external=1');
  assert.deepEqual(archive.accounts.map(account => account.id), [external.id]);
  const active = await json(request, '/api/accounts');
  assert.equal(active.accounts.some(account => account.id === child.id || account.id === external.id), false);
  const { jobs } = await json(request, '/api/jobs');
  assert.equal(jobs.find(job => job.id === '000000000105').state, 'cancelled');
  assert.equal(jobs.find(job => job.id === externalJob).state, 'cancelled');

  assert.equal((await json(request, '/api/accounts/restore', body({ ids: [child.id] }))).restored, 1);
  await json(request, '/api/accounts/external', body({ ids: [external.id], on: false }));
  const restored = (await json(request, '/api/accounts')).accounts.find(account => account.id === child.id);
  assert.equal(restored.parentId, child.parentId);
  assert.equal(restored.poolContainerId, '');
  assert.deepEqual((await json(request, '/api/accounts?deleted=1')).accounts, []);
  assert.deepEqual((await json(request, '/api/accounts?external=1')).accounts, []);
});

test('automatic import exposes a batch for task filters and overview counts the QR backlog separately', async (t) => {
  const { request } = await withServer(t, { autoImport: true });
  const result = await json(request, '/api/accounts/import', body({
    text: 'auto-import@example.test----fixture-password', defaults: { role: 'child' }
  }));
  assert.equal(result.autoImportJobs, 1);
  const { jobs } = await json(request, '/api/jobs?accounts=1');
  const imported = jobs.find(job => job.accountEmail === 'auto-import@example.test');
  const batch = imported.params.chain.batch;
  assert.equal(result.autoImportBatch, batch);
  const filtered = await json(request, '/api/jobs?' + new URLSearchParams({ batch, step: '0' }));
  assert.deepEqual(filtered.jobs.map(job => job.id), [imported.id]);
  assert.deepEqual((await json(request, '/api/jobs?' + new URLSearchParams({ batch, step: '1' }))).jobs, []);
  const { runtime } = await json(request, '/api/overview');
  assert.equal(runtime.waitingQr, 1);
  assert.equal(runtime.reviewingQr, 0);
  assert.equal(runtime.active, 1);
});

test('batch filtering finds older matching jobs outside the recent task limit', async (t) => {
  const { request } = await withServer(t, { extraCompletedJobs: 85 });
  assert.equal((await json(request, '/api/jobs')).jobs.some(job => job.id === '000000000101'), false);
  const filtered = await json(request, '/api/jobs?batch=imp-fixture-history&step=0&phase=done');
  assert.deepEqual(filtered.jobs.map(job => job.id), ['000000000101']);
  assert.deepEqual(filtered.batch, { id: 'imp-fixture-history', steps: ['login', 'agauth', 'gcpunlock'] });
});
