import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';

const directory = await mkdtemp(path.join(tmpdir(), 'foogle-archive-jobs-'));
const dbPath = path.join(directory, 'db.json');
process.env.GUGUGAGA_DB = dbPath;
const { Runner } = await import('../../src/runner.js');
const { getAccount, markAccountsExternal, softRemoveAccounts, restoreAccounts } = await import('../../src/store.js');
const survivor = { id: '111111111111', email: 'survivor@example.test', role: 'child', status: 'logged_in' };
const archived = { id: '222222222222', email: 'archived@example.test', role: 'child', status: 'dead' };

beforeEach(() => writeFile(dbPath, JSON.stringify({ version: 2, seq: 1,
  accounts: { [survivor.id]: survivor, [archived.id]: archived }, proxies: {}, poolContainers: {}
})));
after(() => rm(directory, { recursive: true }));

test('archiving a queued account settles the batch stage for its other accounts', async () => {
  const runner = new Runner();
  runner.pump = () => {};
  runner.handle = async () => ({ ok: true });
  const chain = { batch: 'fixture-archive', steps: ['close', 'verify'], step: 0 };
  for (const account of [survivor, archived]) runner.submit({ accountId: account.id, action: 'close', params: { chain } });
  const finished = await runner.execute(runner.queue.shift());
  assert.equal(finished.state, 'done');
  assert.equal(runner.queue.length, 1);
  const pending = runner.queue[0];
  await markAccountsExternal([archived.id]);
  runner.cancelArchivedJobs([archived.id]);
  assert.equal(pending.state, 'cancelled');
  assert.deepEqual(runner.queue.map(job => [job.accountId, job.action, job.params.chain.step]), [[survivor.id, 'verify', 1]]);
});

test('a task reaching dispatch after archive has no side effects', async () => {
  const runner = new Runner();
  runner.handle = () => assert.fail('Archived jobs must never call the task handler');
  await softRemoveAccounts([archived.id]);
  const job = await runner.execute({ accountId: archived.id, action: 'close', state: 'queued' });
  assert.equal(job.state, 'cancelled');
  assert.equal(job.error, '账号已归档');
});

test('automatic cleanup preserves the restore record when an account was archived during its job', async () => {
  const runner = new Runner();
  runner.handle = async () => {
    await softRemoveAccounts([archived.id]);
    return { ok: true };
  };
  await runner.execute({ accountId: archived.id, action: 'close', params: { autoClean: true } });
  assert.equal(getAccount(archived.id)?.deleted, true);
  assert.equal((await restoreAccounts([archived.id])).restored, 1);
});

test('family acceptance validates the stored parent before touching a browser session', async () => {
  const runner = new Runner();
  runner.ensureSession = () => assert.fail('A mismatched family must never open a browser session');
  const result = await runner.doFamilyAccept({ ...survivor, parentId: 'current-parent' }, { params: { masterId: 'previous-parent' } });
  assert.equal(result.ok, false);
  assert.match(result.detail, /归属已变化/);
});
