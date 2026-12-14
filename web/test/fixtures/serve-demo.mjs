import http from 'node:http';
import { seedCountries, writeCache } from '../../../src/google/sms-catalog.js';
import { seedDemoAccounts } from './demo-accounts.mjs';
import { seedDemoResources } from './demo-resources.mjs';
import { seedDemoRuntime } from './demo-runtime.mjs';
import { seedDemoQr } from './demo-qr.mjs';
import { seedFixtureUsers } from './system-users.mjs';

const reads = new Set([
  '/api/overview', '/api/health', '/api/events', '/api/accounts', '/api/export', '/api/export-text',
  '/api/jobs', '/api/logs', '/api/pool', '/api/proxies', '/api/config', '/api/sms/active', '/api/qr-queue', '/api/auth/me'
]);
const accountView = /^\/api\/accounts\/[0-9a-f]+(?:\/(?:children|profile|totp|qr\.png))?$/;
const manualAnswer = /^\/api\/accounts\/[0-9a-f]+\/container-jobs\/[0-9a-f]+\/answer$/;

function demoAllows(req) {
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET') {
    if (!pathname.startsWith('/api/') || reads.has(pathname) || accountView.test(pathname)) return true;
    return ['/api/sms/countries', '/api/sms/services'].includes(pathname) && !searchParams.has('refresh');
  }
  if (req.method === 'HEAD') return !pathname.startsWith('/api/');
  return req.method === 'POST' && (
    ['/api/auth/login', '/api/auth/logout', '/api/stop-all'].includes(pathname) || manualAnswer.test(pathname) ||
    /^\/api\/accounts\/[0-9a-f]+\/qr-(claim|release)$/.test(pathname)
  );
}

const now = Date.now();
const accounts = await seedDemoAccounts(now);
const pools = await seedDemoResources(now, accounts);
await seedDemoRuntime(now, accounts, pools);
const users = await seedFixtureUsers();
await seedDemoQr(now, accounts, users);
writeCache({
  source: 'seed', fetchedAt: now,
  items: seedCountries(),
  services: { fetchedAt: now, items: [{ code: 'go', name: 'Google' }] }
});

// Wrap the request listener in this process while loading the real console routes.
const createServer = http.createServer;
http.createServer = (handle) => createServer((req, res) => {
  if (demoAllows(req)) return handle(req, res);
  res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ ok: false, error: '演示模式已停用此操作' }));
});
try {
  await import('../../../src/server.js');
} finally {
  http.createServer = createServer;
}
