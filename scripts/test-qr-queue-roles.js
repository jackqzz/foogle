// Exercise the queue route offline without starting the server or touching the account DB.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const start = source.indexOf("if (method === 'GET' && p === '/api/qr-queue')");
const end = source.indexOf('const mQrClaim =', start);
assert.ok(start > 0 && end > start);
const accounts = [
  ['m-queued', 'master', 'manual_qr'], ['m-db', 'master', 'manual_checking'],
  ['m-candidate', 'master', ''], ['c-queued', 'child', 'manual_qr'],
  ['c-db', 'child', 'manual_checking'], ['c-candidate', 'child', ''], ['solo', 'standalone', '']
].map(([id, role, state]) => ({id, role, email: id + '@example.test', agy: {refreshToken: true, shell: {state}}}));
const history = [{accountId: 'm-candidate'}, ...Array.from({length: 41}, (_, i) => ({accountId: 'c-db', id: i}))];
const ensured = [];
const data = await runInNewContext(`(async () => {${source.slice(start, end)}})()`, {
  method: 'GET', p: '/api/qr-queue', url: new URL('http://offline.test/api/qr-queue'),
  listAccounts: () => accounts, getAccount: id => accounts.find(a => a.id === id),
  runner: {jobList: () => [], qrQueueList: () => accounts.filter(a => a.id.endsWith('-queued'))
    .map(a => ({accountId:a.id, email:a.email, shell:a.agy.shell}))},
  process: {cwd: () => '/offline'}, fs: {statSync: () => ({mtimeMs: 0})},
  qrSessionEnsure: async a => { ensured.push(a.id); }, qrClaimLive: () => null,
  qrStatsSnapshot: () => ({counts:{}}), qrSessionList: limit => history.slice(0, limit),
  QR_REFRESH_LIMIT: 3, res: {}, sendJson: (_, status, body) => { assert.equal(status, 200); return body; }
});
assert.deepEqual(Array.from(data.items, a => a.id).sort(), ['c-db', 'c-queued']);
assert.deepEqual(ensured.sort(), ['c-db', 'c-queued']);
assert.deepEqual(Array.from(data.candidates, a => a.id).sort(), ['c-candidate', 'solo']);
assert.deepEqual(Array.from(data.sessions, s => s.id), Array.from({length:40}, (_, i) => i));
assert.ok(!JSON.stringify(data).includes('m-'));
console.log('QR queue role checks passed');
