import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { activeImportJobs, automationFields, automationPatch } from '../src/resources/automationModel.ts';
import { pushRequest, pushSummary } from '../src/resources/pushModel.ts';
import { settingsFields, settingsPatch } from '../src/resources/settingsModel.ts';
import { startFixtureServer } from './fixture-server.mjs';

async function requestJson(request, path, method = 'GET', body) {
  const response = await request(path, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(response.status, 200, `${method} ${path}`);
  return response.json();
}

function sendJson(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(data));
}

async function loopbackTarget(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('saving automation edits changes only their config group', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const { config: baseline } = await requestJson(request, '/api/config');
  const patch = automationPatch('autoAssign', { enabled: true, perMaster: '9' });
  assert.deepEqual(patch, { autoAssign: { enabled: true, perMaster: 5 } });
  await requestJson(request, '/api/config', 'PATCH', patch);

  const { config, meta } = await requestJson(request, '/api/config');
  assert.deepEqual(automationFields(config).autoAssign, { enabled: true, perMaster: '5' });
  for (const key of ['autoProbe', 'autoPush', 'autoImport', 'push', 'roxy']) assert.deepEqual(config[key], baseline[key]);
  assert.equal(typeof meta.autoProbe.queued, 'number');
  assert.equal(typeof meta.autoAssign.assigned, 'number');
  assert.equal(typeof meta.autoPush.duplicated, 'number');
});

test('import runtime includes queued and running automatic batch stages', () => {
  assert.equal(activeImportJobs([
    { state: 'queued', params: { chain: { batch: 'imp-fixture' }, auto: true } },
    { state: 'running', params: { chain: { batch: 'imp-fixture' } } },
    { state: 'done', params: { chain: { batch: 'imp-fixture' } } },
    { state: 'running', params: { auto: true } },
    { state: 'running', params: { chain: { batch: 'manual-fixture' } } },
  ]), 2);
});

test('push settings keep untouched masked credentials, then replace and clear them on request', async (t) => {
  const { rootDir, request, stop } = await startFixtureServer();
  t.after(stop);
  await requestJson(request, '/api/config', 'PATCH', {
    push: { targets: {
      matrixrouter: { baseUrl: 'http://127.0.0.1:1/original', token: 'fixture-admin-token' },
      bykey: {
        name: 'ByKey test target', type: 'agyopen', baseUrl: 'http://127.0.0.1:1',
        username: 'fixture-user', password: 'fixture-original-password', template: 'fixture-template',
      },
    } },
  });

  const { config } = await requestJson(request, '/api/config');
  assert.equal(config.push.targets.matrixrouter.token, '********');
  assert.equal(config.push.targets.bykey.password, '********');
  const edits = settingsPatch(settingsFields(config), {
    matrixrouterBaseUrl: ' http://127.0.0.1:2/updated ',
    bykeyBatch: ' fixture-batch ',
  }, config.push);
  assert.deepEqual(edits, { push: { targets: {
    matrixrouter: { baseUrl: 'http://127.0.0.1:2/updated' },
    bykey: { batch: 'fixture-batch' },
  } } });
  const { config: saved } = await requestJson(request, '/api/config', 'PATCH', edits);
  assert.equal(saved.push.targets.matrixrouter.token, '********');
  assert.equal(saved.push.targets.bykey.password, '********');
  assert.equal(saved.push.targets.bykey.template, 'fixture-template');
  assert.equal(saved.push.targets.bykey.name, 'ByKey test target');

  const replacing = settingsPatch(settingsFields(saved), {
    matrixrouterToken: '',
    bykeyPassword: 'fixture-replaced-password',
  }, saved.push);
  assert.deepEqual(replacing, { push: { targets: {
    matrixrouter: { token: '' },
    bykey: { password: 'fixture-replaced-password' },
  } } });
  const { config: replaced } = await requestJson(request, '/api/config', 'PATCH', replacing);
  assert.equal(replaced.push.targets.matrixrouter.token, '');
  assert.equal(replaced.push.targets.bykey.password, '********');
  const disk = JSON.parse(await readFile(path.join(rootDir, 'config/settings.json'), 'utf8'));
  assert.ok(!disk.push.targets.matrixrouter.token);
  assert.equal(disk.push.targets.bykey.password, 'fixture-replaced-password');
});

test('creating a ByKey target sets the open API contract', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const { config } = await requestJson(request, '/api/config');
  const patch = settingsPatch(settingsFields(config), {
    bykeyBaseUrl: 'http://127.0.0.1:1',
    bykeyUsername: 'fixture-user',
    bykeyPassword: 'fixture-password',
  }, config.push);
  await requestJson(request, '/api/config', 'PATCH', patch);
  const { targets } = await requestJson(request, '/api/push/targets');
  const byKey = targets.find((target) => target.id === 'bykey');
  assert.equal(byKey.type, 'agyopen');
  assert.equal(byKey.name, 'ByKey');
  assert.equal(byKey.tokenSet, true);
  assert.equal(Object.hasOwn(byKey, 'password'), false);
});

test('Roxy probes can use a draft endpoint and key before saving', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const baseUrl = await loopbackTarget(t, (req, res) => {
    if (req.url === '/draft/browser/workspace?page_index=1&page_size=1' && req.headers.token === 'fixture-draft-key') {
      return sendJson(res, 200, { code: 0, data: { rows: [{ project_name: 'Fixture team' }], total: 1 } });
    }
    return sendJson(res, 401, { code: 401, msg: 'invalid token' });
  });
  await requestJson(request, '/api/config', 'PATCH', { roxy: { baseUrl: `${baseUrl}/stored`, apiKey: 'fixture-saved-key' } });
  const draft = { baseUrl: `${baseUrl}/draft`, apiKey: 'fixture-draft-key' };
  const probe = await requestJson(request, '/api/roxy/probe', 'POST', draft);
  assert.equal(probe.ok, true);
  assert.equal(probe.workspace, 'Fixture team');
  const failure = await requestJson(request, '/api/roxy/probe', 'POST', { ...draft, apiKey: '********' });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /invalid token/);
  const { config } = await requestJson(request, '/api/config');
  assert.equal(config.roxy.baseUrl, `${baseUrl}/stored`);
  assert.equal(config.roxy.apiKey, '********');
});

test('ByKey probes check the credentials from each draft', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const baseUrl = await loopbackTarget(t, async (req, res) => {
    if (req.url === '/open/v1/auth/token' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { username, password } = JSON.parse(body);
      if (username === 'fixture-user' && password === 'fixture-valid') {
        return sendJson(res, 200, { access_token: 'fixture-access-token', expires_in: 3600 });
      }
      return sendJson(res, 401, { error: 'invalid_credentials' });
    }
    if (req.url === '/open/v1/intake/options' && req.headers.authorization === 'Bearer fixture-access-token') {
      return sendJson(res, 200, { templates: [{ batches: [{ batchId: 'fixture' }] }], quota: { canCreate: true } });
    }
    sendJson(res, 404, { error: 'unexpected request' });
  });

  const draft = { target: 'bykey', type: 'agyopen', baseUrl, username: 'fixture-user' };
  const valid = await requestJson(request, '/api/push/probe', 'POST', { ...draft, password: 'fixture-valid' });
  assert.equal(valid.ok, true);
  assert.match(valid.detail, /批次 1/);
  const invalid = await requestJson(request, '/api/push/probe', 'POST', { ...draft, password: 'fixture-invalid' });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /401/);
});

test('saving a different ByKey endpoint or login invalidates its cached delivery token', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const authentications = [];
  const authorizations = [];
  const baseUrl = await loopbackTarget(t, async (req, res) => {
    const [, target, ...parts] = req.url.split('/');
    const route = parts.join('/');
    if (route === 'open/v1/auth/token') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const { password } = JSON.parse(body);
      authentications.push(target);
      return sendJson(res, 200, { access_token: `${target}-${password}`, expires_in: 3600 });
    }
    if (route === 'open/v1/intake/options') {
      authorizations.push(req.headers.authorization);
      return sendJson(res, 200, { templates: [{ batches: [{ batchId: 'fixture' }] }], quota: { canCreate: false } });
    }
    return sendJson(res, 404, {});
  });
  const { accounts } = await requestJson(request, '/api/accounts');
  const account = accounts.find(row => row.agy?.refreshToken);
  const send = async () => {
    const response = await request('/api/push', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'bykey', ids: [account.id] })
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /quota.canCreate=false/);
  };
  async function save(settings) {
    await requestJson(request, '/api/config', 'PATCH', { push: { targets: { bykey: settings } } });
  }

  await save({ type: 'agyopen', baseUrl: `${baseUrl}/old`, username: 'fixture-user', password: 'fixture-first' });
  await send();
  await send();
  await save({ baseUrl: `${baseUrl}/new` });
  await send();
  await save({ password: 'fixture-second' });
  await send();

  assert.deepEqual(authentications, ['old', 'new', 'new']);
  assert.deepEqual(authorizations, ['Bearer old-fixture-first', 'Bearer old-fixture-first', 'Bearer new-fixture-first', 'Bearer new-fixture-second']);
});

test('push probes report JSON errors from the target as failures', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const baseUrl = await loopbackTarget(t, (req, res) => {
    if (req.url === '/open/v1/auth/token') {
      return sendJson(res, 200, { access_token: 'fixture-access-token', expires_in: 3600 });
    }
    if (req.url === '/admin/oauth-accounts') {
      return sendJson(res, 503, { data: [], error: 'temporarily unavailable' });
    }
    sendJson(res, 503, { error: 'temporarily unavailable' });
  });

  const matrixrouter = await requestJson(request, '/api/push/probe', 'POST', {
    target: 'matrixrouter', baseUrl, token: 'fixture-admin-token',
  });
  assert.equal(matrixrouter.ok, false);
  assert.match(matrixrouter.error, /503/);
  const bykey = await requestJson(request, '/api/push/probe', 'POST', {
    target: 'bykey', type: 'agyopen', baseUrl, username: 'fixture-user', password: 'fixture-password',
  });
  assert.equal(bykey.ok, false);
  assert.match(bykey.error, /503/);
});

test('push requires a ready target and explicit authorized accounts', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const { targets } = await requestJson(request, '/api/push/targets');
  const selection = [{ id: 'selected', email: 'selected@example.test', authorized: true }];
  const target = targets.find((option) => option.id === 'matrixrouter');
  assert.equal(pushRequest(selection, target, 'none'), null);
  const configured = { ...target, tokenSet: true };
  assert.equal(pushRequest([], configured, 'none'), null);
  assert.equal(pushRequest([{ ...selection[0], authorized: false }], configured, 'none'), null);
  assert.equal(pushRequest(selection, { ...configured, enabled: false }, 'none'), null);
  assert.equal(pushRequest(selection, { ...configured, baseUrl: '' }, 'none'), null);
});

test('push results show duplicates, skips and failures separately when a batch aborts', async (t) => {
  const { request, stop } = await startFixtureServer();
  t.after(stop);
  const { accounts } = await requestJson(request, '/api/accounts');
  const authorized = accounts.filter((account) => account.email !== 'independent.sam@example.test').slice(0, 5);
  const selectedIds = new Set(authorized.map((account) => account.id));
  for (const { id } of authorized) {
    await requestJson(request, `/api/accounts/${id}/agy-token`, 'POST', { refreshToken: 'fixture-refresh-placeholder' });
  }
  const updated = await requestJson(request, '/api/accounts');
  const selection = updated.accounts.filter((account) => selectedIds.has(account.id) || account.email === 'independent.sam@example.test')
    .map(({ id, email, agy }) => ({ id, email, authorized: Boolean(agy?.refreshToken) }));
  const ordered = selection.filter((account) => account.authorized);
  const sent = [];
  const baseUrl = await loopbackTarget(t, async (req, res) => {
    if (req.headers['x-admin-token'] !== 'fixture-admin-token') return sendJson(res, 401, { error: 'invalid token' });
    if (req.url === '/admin/oauth-accounts') return sendJson(res, 200, [{ label: ordered[0].email }]);
    if (req.url === '/admin/oauth/antigravity/import' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      sent.push(JSON.parse(body).label);
      if (sent.length === 1) return sendJson(res, 201, { id: 'fixture-remote-id' });
      if (sent.length === 2) return sendJson(res, 400, { error: 'invalid_grant' });
      return sendJson(res, 503, { error: 'service unavailable' });
    }
    return sendJson(res, 404, { error: 'unexpected request' });
  });
  await requestJson(request, '/api/config', 'PATCH', { push: { targets: { matrixrouter: { baseUrl, token: 'fixture-admin-token' } } } });
  const { targets } = await requestJson(request, '/api/push/targets');
  const batch = pushRequest(selection, targets.find((option) => option.id === 'matrixrouter'), 'none');
  assert.deepEqual(batch.ids, ordered.map((account) => account.id));
  const result = await requestJson(request, '/api/push', 'POST', batch);
  const summary = pushSummary(selection, result);
  assert.equal(summary.aborted, true);
  assert.deepEqual(summary.counts, { pushed: 1, duplicate: 1, skipped: 2, failed: 2, unreported: 0 });
  assert.deepEqual(sent, ordered.slice(1, 4).map((account) => account.email));
  assert.equal(summary.rows.find((row) => row.status === 'pushed').remoteId, 'fixture-remote-id');
  assert.match(summary.rows.find((row) => row.id === ordered[2].id).detail, /invalid_grant/);
  assert.match(summary.rows.find((row) => row.id === ordered[4].id).detail, /前序中断/);
  assert.equal(summary.rows.find((row) => row.email === 'independent.sam@example.test').status, 'skipped');
});

test('skipped ByKey rows do not inflate the failure count', () => {
  const selection = [
    { id: 'skipped', email: 'skipped@example.test', authorized: true },
    { id: 'missing', email: 'unreported@example.test', authorized: true },
  ];
  const summary = pushSummary(selection, {
    target: 'bykey', pushed: 0, duplicate: 0, failed: 1, aborted: true,
    results: [{ id: 'skipped', email: 'skipped@example.test', skipped: true, ok: false, error: 'HTTP 429' }],
  });
  assert.equal(summary.aborted, true);
  assert.deepEqual(summary.counts, { pushed: 0, duplicate: 0, skipped: 1, failed: 0, unreported: 1 });
  assert.equal(summary.rows[1].detail, '批次中断后未返回结果');
});
