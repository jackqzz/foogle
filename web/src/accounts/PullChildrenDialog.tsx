import { useState } from 'react';
import type { FormEvent } from 'react';
import { errorMessage } from '../api';
import { Button, Dialog, Empty, Notice, useFeedback } from '../ui';
import { InviteBadge } from './account-display';
import { accountPath, post, readAccounts } from './account-requests';
import { buildAccountIndex, masterAssignment, pullCandidates } from './model';
import type { Account, AccountIndex } from './model';

export function PullChildrenDialog({ master, index, onClose, onChanged }: {
  master: Account; index: AccountIndex; onClose: () => void; onChanged: () => void;
}) {
  const candidates = pullCandidates(index, master.id);
  const [selection, setSelection] = useState(() => new Set(candidates.filter(row => !row.unavailable && row.account.parentId === master.id)
    .map(row => row.account.id)));
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const notify = useFeedback();
  const term = search.trim().toLowerCase();
  const visible = candidates.filter(({ account }) => account.email.toLowerCase().includes(term));
  const picked = candidates.filter(row => !row.unavailable && selection.has(row.account.id));

  function select(id: string, value: boolean) {
    setSelection(previous => {
      const next = new Set(previous);
      if (value) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving || !picked.length) return;
    setSaving(true);
    setError('');
    let assigned = 0;
    try {
      const latest = buildAccountIndex(await readAccounts());
      if (latest.byId.get(master.id)?.role !== 'master') throw new Error('母号已不在账号列表中');
      const ids = picked.map(row => row.account.id);
      const accounts = pullCandidates(latest, master.id).filter(row => !row.unavailable && ids.includes(row.account.id));
      if (accounts.length !== ids.length) throw new Error('部分账号的状态或归属已变化，请重新选择');
      const assignment = masterAssignment(accounts.filter(row => row.account.parentId !== master.id || row.account.role !== 'child')
        .map(row => row.account.id), master.email);
      if (assignment) {
        const response = await post<{ updated: number; errors?: { error: string }[] }>('/api/accounts/batch-edit', assignment);
        assigned = response.updated;
        onChanged();
        if (response.errors?.length) throw new Error(response.errors[0].error);
      }
      await post(accountPath(master.id, 'family'), { params: { childIds: ids } });
      onChanged();
      onClose();
      notify(`已提交 ${ids.length} 个子号的家庭邀请任务`, 'success');
    } catch (failure) {
      onChanged();
      setError(`${assigned ? `已关联 ${assigned} 个账号。` : ''}提交失败 · ${errorMessage(failure)}`);
    } finally {
      setSaving(false);
    }
  }

  return <Dialog title="拉子号" onClose={() => { if (!saving) onClose(); }}>
    <form className="grid gap-4" onSubmit={event => void submit(event)}>
      <Notice>勾选要加入 {master.email} 家庭组的账号。提交后先确认母子归属，再发送邀请。</Notice>
      <input type="search" className="field" aria-label="搜索候选子号" placeholder="搜索邮箱" value={search}
        disabled={saving} onChange={event => setSearch(event.target.value)} />
      {visible.length ? <ul className="max-h-80 divide-y divide-line overflow-auto rounded-md border border-line">
        {visible.map(({ account, unavailable, note }) => <li key={account.id}>
          <label className="flex items-start gap-2.5 px-3 py-2.5 font-normal">
            <input className="mt-1" type="checkbox" aria-label={`选择 ${account.email}`} disabled={saving || Boolean(unavailable)}
              checked={!unavailable && selection.has(account.id)} onChange={event => select(account.id, event.target.checked)} />
            <span className="grid min-w-0 gap-1"><span className="font-medium wrap-anywhere">{account.email}</span>
              <span className="muted text-xs wrap-anywhere">{unavailable || note}</span></span>
            <span className="ml-auto"><InviteBadge state={account.inviteState} /></span>
          </label>
        </li>)}
      </ul> : <Empty>没有符合条件的候选账号</Empty>}
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="actions justify-between">
        <span className="muted text-xs">已选 {picked.length} 个</span>
        <div className="actions">
          <Button disabled={saving} onClick={onClose}>取消</Button>
          <Button type="submit" variant="primary" disabled={!picked.length} loading={saving} loadingLabel="提交中…">确认邀请</Button>
        </div>
      </div>
    </form>
  </Dialog>;
}
