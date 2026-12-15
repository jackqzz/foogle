import assert from 'node:assert/strict';
import test from 'node:test';
import {
  accountImportBody,
  batchRequest,
  buildAccountIndex,
  closeRemovedAccount,
  masterAssignment,
  pullCandidates,
  readAccountFilters,
  selectedRows,
  textExportPath,
  visibleAccounts
} from '../src/accounts/model.ts';

const master = {
  id: 'a1', email: 'master@example.test', role: 'master', status: 'logged_in',
  slots: { used: 2 }, inspect: { subscription: { state: 'active', items: [{ name: 'AI Pro' }] } }
};
const withoutSubscription = {
  id: 'a2', email: 'empty@example.test', role: 'master', status: 'pending',
  slots: { used: 1 }, inspect: { subscription: { state: 'none' } }
};
const activeChild = {
  id: 'c1', email: 'member@example.test', role: 'child', status: 'logged_in',
  parentId: 'a1', parentEmail: master.email, poolContainerId: 'pool-1', createdAt: 100
};
const deadChild = {
  id: 'c2', email: 'blocked@example.test', role: 'child', status: 'suspended',
  parentId: 'a1', parentEmail: master.email, poolContainerId: 'pool-1', screen: { state: 'dead' }, createdAt: 110
};
const unassignedChild = {
  id: 'c3', email: 'alpha@example.test', role: 'child', status: 'pending', poolContainerId: 'pool-2', createdAt: 300
};
const emptyParentChild = {
  id: 'c4', email: 'other@example.test', role: 'child', status: 'pending',
  parentId: 'a2', parentEmail: withoutSubscription.email, createdAt: 210
};
const standalone = {
  id: 'b1', email: 'beta@example.test', role: 'standalone', status: 'pending', createdAt: 300, label: '待处理组'
};

const index = buildAccountIndex({
  tree: [
    { ...master, children: [activeChild, deadChild] },
    { ...withoutSubscription, children: [emptyParentChild] }
  ],
  standalone: [standalone, unassignedChild]
});
const preferred = { hideDead: true, hideNoSub: true };
const ids = (rows) => rows.map((row) => row.id);

test('child rows use descending import time with email ties and honor display preferences', () => {
  assert.deepEqual(ids(visibleAccounts(index, 'children', preferred)), ['c3', 'b1', 'c1']);
});

test('masters preserve tree order and display only masters', () => {
  assert.deepEqual(ids(visibleAccounts(index, 'masters', { ...preferred, hideNoSub: false })), ['a1', 'a2']);
});

test('a strict status filter cannot expose a related row with a different status', () => {
  assert.deepEqual(ids(visibleAccounts(index, 'children', { ...preferred, status: 'logged_in' })), ['c1']);
  assert.deepEqual(ids(visibleAccounts(index, 'masters', { ...preferred, status: 'pending' })), []);
});

test('the importer filter also counts children of an owned master as the importer\'s', () => {
  const indexed = buildAccountIndex({ tree: [
    { ...master, importedBy: 'operator-a', children: [{ ...activeChild, importedBy: 'operator-b' }, deadChild] }
  ] });
  const filter = readAccountFilters(new URLSearchParams('importedBy=operator-b'));
  assert.deepEqual(ids(visibleAccounts(indexed, 'masters', { ...preferred, ...filter })), []);
  assert.deepEqual(ids(visibleAccounts(indexed, 'children', { ...preferred, ...filter })), ['c1']);
  /* operator-a 名下母号的子号（含无归属 deadChild）一并归 a——归属软隔离语义 */
  const owned = readAccountFilters(new URLSearchParams('importedBy=operator-a'));
  assert.deepEqual(ids(visibleAccounts(indexed, 'masters', { ...preferred, ...owned })), ['a1']);
  assert.deepEqual(ids(visibleAccounts(indexed, 'children', { ...preferred, hideDead: false, ...owned })), ['c2', 'c1']);
  assert.deepEqual(ids(visibleAccounts(indexed, 'children', { ...preferred, hideDead: false, importedBy: 'none' })), ['c2']);
});

test('local search matches case-insensitive parent emails without carrying over unrelated rows', () => {
  assert.deepEqual(ids(visibleAccounts(index, 'children', { ...preferred, search: 'EMPTY@EXAMPLE.TEST' })), ['c4']);
  assert.deepEqual(ids(visibleAccounts(index, 'children', { ...preferred, search: '待处理组' })), ['b1']);
});

test('dead-health links can show a screen-marked member of a particular pool and parent', () => {
  const filters = readAccountFilters(new URLSearchParams('health=dead&pool=pool-1&parent=a1&showDead=1'));
  assert.deepEqual(ids(visibleAccounts(index, 'children', { ...preferred, ...filters })), ['c2']);
});

test('showDead includes a dead master without revealing a master with no subscription', () => {
  const masters = buildAccountIndex({
    tree: [{ ...master, status: 'dead' }, withoutSubscription]
  });
  const filters = readAccountFilters(new URLSearchParams('showDead=1'));
  assert.deepEqual(ids(visibleAccounts(masters, 'masters', { ...preferred, ...filters })), ['a1']);
});

test('selecting a linked parent includes eligible children even when their parent has no subscription', () => {
  assert.deepEqual(ids(visibleAccounts(index, 'children', { ...preferred, parentId: 'a2' })), ['c4']);
});

test('the standalone total on the overview opens only standalone accounts', () => {
  const filters = readAccountFilters(new URLSearchParams('role=standalone'));
  assert.deepEqual(ids(visibleAccounts(index, 'children', { ...preferred, ...filters })), ['b1']);
});

test('checking all visible rows never retains an ID filtered out or from another role page', () => {
  const previous = new Set(['a1', 'b1', 'c1', 'c2']);
  const current = visibleAccounts(index, 'children', { ...preferred, parentId: 'a1' });
  assert.deepEqual(ids(selectedRows(current, previous)), ['c1']);
  assert.deepEqual(ids(selectedRows(visibleAccounts(index, 'masters', preferred), new Set(['b1', 'c1', 'c2']))), []);
});

test('an ordinary empty selection submits only the explicit IDs of visible rows', () => {
  const shown = visibleAccounts(index, 'children', { ...preferred, poolId: 'pool-1' });
  assert.deepEqual(batchRequest('login', shown, new Set()), { action: 'login', ids: ['c1'] });
  assert.equal(batchRequest('login', [], new Set(['a1'])), null);
});

test('family mutations require an explicitly selected related child visible in the current listing', () => {
  const shown = visibleAccounts(index, 'children', preferred);
  assert.equal(batchRequest('family', shown, new Set()), null);
  assert.equal(batchRequest('familyremove', shown, new Set(['a1', 'b1', 'c2', 'c3'])), null);
  assert.deepEqual(batchRequest('family', shown, new Set(['a1', 'b1', 'c1', 'c2', 'c3'])), {
    action: 'family', ids: ['c1']
  });
});

test('preview and commit use the same imported text and master defaults', () => {
  const draft = { kind: 'masters', text: 'a@example.test----pw\n', proxy: ' https://proxy.example.test:443 ' };
  assert.deepEqual(accountImportBody(draft, true), {
    text: 'a@example.test----pw\n',
    defaults: { role: 'master', proxy: 'https://proxy.example.test:443' },
    dryRun: true, mastersOnly: true
  });
  assert.deepEqual(accountImportBody(draft, false), {
    text: 'a@example.test----pw\n',
    defaults: { role: 'master', proxy: 'https://proxy.example.test:443' },
    dryRun: false, mastersOnly: true, childStorage: 'pool'
  });
});

test('child imports use child defaults without a master assignment', () => {
  assert.deepEqual(accountImportBody({ kind: 'children', text: 'a@example.test----pw' }, true).defaults, {
    role: 'child'
  });
});

test('pulling children uses verified unlock state and rejects dead, joined or in-flight foreign accounts', () => {
  const unlocked = { unlockedForFamily: true };
  const candidates = buildAccountIndex({ accounts: [master, withoutSubscription,
    { ...activeChild, agy: unlocked },
    { ...deadChild, agy: unlocked },
    { ...unassignedChild, agy: { unlockedForFamily: false } },
    { ...standalone, agy: unlocked },
    { ...emptyParentChild, inviteState: 'sent', agy: unlocked },
    { ...activeChild, id: 'joined', email: 'joined@example.test', inviteState: 'joined', agy: unlocked }
  ] });
  assert.deepEqual(pullCandidates(candidates, master.id).filter(row => !row.unavailable)
    .map(row => row.account.id).sort(), [activeChild.id, standalone.id].sort());
});

test('an explicit import follow-up is sent only on confirmation', () => {
  const draft = { kind: 'children', text: 'a@example.test----pw', afterAction: 'warmup' };
  assert.equal(accountImportBody(draft, true).afterAction, undefined);
  assert.equal(accountImportBody(draft, false).afterAction, 'warmup');
});

test('unlinking an account sends only an empty parent email so the server keeps its role', () => {
  assert.deepEqual(masterAssignment(['c1'], ''), { ids: ['c1'], set: { parentEmail: '' } });
  assert.deepEqual(masterAssignment(['b1'], master.email), {
    ids: ['b1'], set: { parentEmail: 'master@example.test', role: 'child' }
  });
  assert.equal(masterAssignment([], master.email), null);
});

test('a text export gives explicit selection precedence and requires a parent for by-parent export', () => {
  assert.equal(textExportPath(['c1', 'c3'], 'by_parent', 'a2'), '/api/export-text?ids=c1%2Cc3');
  assert.equal(textExportPath([], 'by_parent', 'a2'), '/api/export-text?scope=by_parent&parent=a2');
  assert.equal(textExportPath([], 'by_parent'), null);
});

test('a completed removal closes only the affected drawer and keeps the current filters', () => {
  assert.equal(closeRemovedAccount(new URLSearchParams('parent=a1&account=c3'), ['c1']), null);
  assert.equal(String(closeRemovedAccount(new URLSearchParams('parent=a1&account=c1&status=logged_in'), ['c1'])),
    'parent=a1&status=logged_in');
});
