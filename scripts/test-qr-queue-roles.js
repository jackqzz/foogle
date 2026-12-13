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
  getChannel: () => null, channelAccountVisible: () => true, channelSessionVisible: () => true,
  QR_REFRESH_LIMIT: 3, res: {}, sendJson: (_, status, body) => { assert.equal(status, 200); return body; }
});
assert.deepEqual(Array.from(data.items, a => a.id).sort(), ['c-db', 'c-queued']);
assert.deepEqual(ensured.sort(), ['c-db', 'c-queued']);
assert.deepEqual(Array.from(data.candidates, a => a.id).sort(), ['c-candidate', 'solo']);
assert.deepEqual(Array.from(data.sessions, s => s.id), Array.from({length:40}, (_, i) => i));
assert.ok(!JSON.stringify(data).includes('m-'));
console.log('QR queue role checks passed');

/* ---------- 渠道作用域：?cid=<key> 时整页（items/candidates/sessions）收窄到该渠道 ---------- */
const CH = 'a'.repeat(32);
const scopedAccounts = [
  // bound-other：已绑别的渠道 → 本渠道页不该出现
  {id: 'bound-other', role: 'child', email: 'bo@example.test', channelId: 'b'.repeat(32), agy: {refreshToken: true, shell: {state: 'manual_qr'}}},
  // bound-mine：已绑本渠道
  {id: 'bound-mine', role: 'child', email: 'bm@example.test', channelId: CH, agy: {refreshToken: true, shell: {state: ''}}},
  // unbound：公共池，本渠道应可见
  {id: 'unbound', role: 'child', email: 'ub@example.test', channelId: '', agy: {refreshToken: true, shell: {state: ''}}}
];
const scopedHistory = [
  {id: 'h-bound-other', accountId: 'bound-other', owner: 'b'.repeat(32)},
  {id: 'h-bound-mine', accountId: 'bound-mine', owner: 'laos'},
  {id: 'h-unbound-mine', accountId: 'unbound', owner: CH},
  {id: 'h-unbound-other', accountId: 'unbound', owner: 'bt'}
];
const scoped = await runInNewContext(`(async () => {${source.slice(start, end)}})()`, {
  method: 'GET', p: '/api/qr-queue', url: new URL('http://offline.test/api/qr-queue?cid=' + CH),
  listAccounts: () => scopedAccounts, getAccount: id => scopedAccounts.find(a => a.id === id),
  runner: {jobList: () => [], qrQueueList: () => []},
  process: {cwd: () => '/offline'}, fs: {statSync: () => ({mtimeMs: 0})},
  qrSessionEnsure: async () => {}, qrClaimLive: () => null,
  qrStatsSnapshot: () => ({counts:{}}), qrSessionList: limit => scopedHistory.slice(0, limit),
  // 真实语义的桩：渠道存在；按 channelId 判定账号；按 channelSessionVisible 判定记录
  getChannel: k => (k === CH ? {key: CH, total: 1} : null),
  channelAccountVisible: (a, cid) => !cid || !a.channelId || a.channelId === cid,
  channelSessionVisible: (s, a, cid) => !cid || a.channelId === cid || s.owner === cid,
  QR_REFRESH_LIMIT: 3, res: {}, sendJson: (_, status, body) => { assert.equal(status, 200); return body; }
});
// 已绑其它渠道的账号不应出现在任何区
const scopedIds = [...scoped.items, ...scoped.candidates].map(a => a.id);
assert.ok(!scopedIds.includes('bound-other'), '已绑其它渠道的账号不该出现');
// 本渠道的账号与公共池账号都在
assert.deepEqual(Array.from(scoped.candidates, a => a.id).sort(), ['bound-mine', 'unbound']);
// 扫码记录：bound-mine 的全部记录可见（含 laos 扫的）；unbound 只显示本渠道扫的
assert.deepEqual(Array.from(scoped.sessions, s => s.id).sort(), ['h-bound-mine', 'h-unbound-mine']);
// 统计只给本渠道（跨 vm 上下文对象原型不同，按 JSON 比）
assert.deepEqual(JSON.parse(JSON.stringify(scoped.stats)), {[CH]: 1});
assert.equal(scoped.scope, CH);
console.log('QR queue channel scope checks passed');
