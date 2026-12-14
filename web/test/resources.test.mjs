import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { poolProxyLabel } from '../src/resources/poolModel.ts';
import { assignmentFeedback, proxyRows, selectedProxyIds } from '../src/resources/proxyModel.ts';
import { countryChoices, settingsFields, settingsPatch } from '../src/resources/settingsModel.ts';
import { startFixtureServer } from './fixture-server.mjs';

test('the failed proxy filter keeps batch actions scoped to visible, existing selections', () => {
  const items = [
    { id: 'healthy', status: 'ok' },
    { id: 'failed', status: 'fail' },
    { id: 'untested', status: 'unchecked' },
    { id: 'another-failure', status: 'fail' },
  ];
  const rows = proxyRows(items, 'fail');
  assert.deepEqual(rows.map((row) => row.id), ['failed', 'another-failure']);
  assert.deepEqual(selectedProxyIds(rows, new Set(['healthy', 'deleted', 'failed'])), ['failed']);
  assert.deepEqual(selectedProxyIds(rows, new Set(['healthy', 'deleted'])), []);
  assert.deepEqual(proxyRows(items, 'unknown'), items);
});

test('proxy assignment feedback counts newly assigned accounts from the numeric API field', () => {
  const result = assignmentFeedback({ assigned: 2, exhausted: ['unassigned@example.test'], reclaimed: 1 });
  assert.match(result.message, /已为 2 个账号分配代理/);
  assert.match(result.message, /1 个账号待分配/);
  assert.match(result.message, /回收 1 条绑定/);
  assert.equal(result.tone, 'warning');
});

test('pool proxy labels reveal only the endpoint for every supported authentication format', () => {
  assert.equal(poolProxyLabel('socks5://user:***@proxy.example.test:1080'), 'socks5://proxy.example.test:1080');
  assert.equal(poolProxyLabel('user:secret@proxy.example.test:8080'), 'proxy.example.test:8080');
  assert.equal(poolProxyLabel('proxy.example.test:8080:user:secret'), 'proxy.example.test:8080');
  assert.equal(poolProxyLabel(''), '直连');
});

test('settings preserve untouched credentials and the original timeout while applying sparse edits', () => {
  const config = {
    browserMode: 'edge',
    roxy: { baseUrl: 'http://roxy.example.test:50000', apiKey: 'test-existing-key' },
    proxy: { upstream: 'socks5://proxy.example.test:1080', maxAccountsPerProxy: 3 },
    sms: { codeTimeoutMs: 90500, country: 187 },
  };
  const baseline = settingsFields(config);
  assert.equal(baseline.smsTimeoutSeconds, '91');
  assert.deepEqual(settingsPatch(baseline, {
    browserMode: 'edge',
    roxyBaseUrl: ' http://replacement.example.test:50000 ',
    proxyMaxAccounts: '6',
  }), {
    roxy: { baseUrl: 'http://replacement.example.test:50000' },
    proxy: { maxAccountsPerProxy: 6 },
  });
});

test('settings normalize edited seconds to milliseconds and allow deliberate clearing', () => {
  const baseline = settingsFields({
    headless: true,
    adspower: { apiKey: 'test-existing-key' },
    family: { invitees: ['first@example.test'] },
    sms: { country: 187, minPrice: 0.045, autoCancelOnFail: true },
  });
  assert.deepEqual(settingsPatch(baseline, {
    headless: false,
    adsApiKey: '',
    familyInvitees: 'first@example.test; second@example.test\nthird@example.test',
    smsCountry: '0',
    smsMinPrice: '',
    smsMaxPrice: '0',
    smsTimeoutSeconds: '125',
    smsAutoCancel: false,
  }), {
    headless: false,
    adspower: { apiKey: '' },
    family: { invitees: ['first@example.test', 'second@example.test', 'third@example.test'] },
    sms: { country: 0, minPrice: null, maxPrice: 0, codeTimeoutMs: 125000, autoCancelOnFail: false },
  });
});

test('settings fall back to existing defaults for empty numeric inputs when changed', () => {
  const baseline = settingsFields({
    maxConcurrentInstances: 5,
    proxy: { maxAccountsPerProxy: 5 },
    sms: { service: 'custom', codeTimeoutMs: 110000, maxNumbers: 5 },
  });
  assert.deepEqual(settingsPatch(baseline, {
    maxConcurrentInstances: '',
    proxyMaxAccounts: '',
    smsService: '',
    smsTimeoutSeconds: '',
    smsMaxNumbers: '',
  }), {
    maxConcurrentInstances: 3,
    proxy: { maxAccountsPerProxy: 3 },
    sms: { service: 'go', codeTimeoutMs: 90000, maxNumbers: 2 },
  });
});

test('a catalog refresh preserves a configured country absent from the catalog', () => {
  const russia = { id: 0, name: '俄罗斯', price: 0.23, count: 120 };
  const catalog = [russia];
  assert.deepEqual(countryChoices(catalog, '187'), [{ id: 187, name: '当前配置' }, russia]);
  assert.deepEqual(countryChoices(catalog, '0'), catalog);
});

async function request(fetcher, route, method = 'GET', body) {
  const response = await fetcher(route, {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(response.status, 200, `${method} ${route}`);
  return response.json();
}

test('checking filtered proxy IDs leaves hidden proxy health unchanged on the server', async (t) => {
  const { request: fetcher, stop } = await startFixtureServer();
  t.after(stop);
  const { items } = await request(fetcher, '/api/proxies');
  const selected = new Set(items.map((proxy) => proxy.id));
  const failed = items.find((proxy) => proxy.status === 'fail');
  const ids = selectedProxyIds(proxyRows(items, 'fail'), selected);
  const result = await request(fetcher, '/api/proxies/check', 'POST', { ids });
  assert.equal(result.checked, 1);
  assert.deepEqual(result.results.map(({ id }) => id), [failed.id]);
  assert.equal(result.items.filter((proxy) => proxy.status === 'ok').length, 2);
});

test('settings readback retains server fields outside the sparse form patch', async (t) => {
  const { rootDir, request: fetcher, stop } = await startFixtureServer();
  t.after(stop);
  await request(fetcher, '/api/config', 'PATCH', {
    roxy: { apiKey: 'fixture-existing-key' },
    sms: { codeTimeoutMs: 90500 },
  });
  const { config } = await request(fetcher, '/api/config');
  const patch = settingsPatch(settingsFields(config), {
    roxyBaseUrl: 'http://127.0.0.1:1',
    smsCountry: '187',
  });
  await request(fetcher, '/api/config', 'PATCH', patch);

  const { config: saved } = await request(fetcher, '/api/config');
  assert.equal(saved.roxy.baseUrl, 'http://127.0.0.1:1');
  assert.equal(saved.roxy.apiKey, '********');
  const disk = JSON.parse(await readFile(path.join(rootDir, 'config/settings.json'), 'utf8'));
  assert.equal(disk.roxy.apiKey, 'fixture-existing-key');
  assert.equal(saved.sms.country, 187);
  assert.equal(saved.sms.codeTimeoutMs, 90500);
  assert.equal(saved.proxy.maxAccountsPerProxy, 1);
});
