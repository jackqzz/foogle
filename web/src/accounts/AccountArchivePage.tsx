import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../api';
import { Badge, Button, Empty, Loading, Notice, PageHeader, Panel, RefreshButton } from '../ui';
import { clock, roleLabels, StatusBadge } from './account-display';
import { post, useAccountOperations } from './account-requests';
import type { Account } from './model';

type ArchivedAccount = Account & { externalAt?: number; deletedAt?: number };

export function AccountArchivePage({ mode }: { mode: 'external' | 'deleted' }) {
  const external = mode === 'external';
  const [search, setSearch] = useState('');
  const archive = useQuery({
    queryKey: ['accounts', 'archive', mode],
    queryFn: ({ signal }) => api<{ accounts: ArchivedAccount[] }>(`/api/accounts?${mode}=1`, { signal }),
  });
  const operations = useAccountOperations();
  const query = search.trim().toLowerCase();
  const rows = (archive.data?.accounts ?? []).filter(account => [account.email, account.label, account.parentEmail]
    .some(value => value?.toLowerCase().includes(query)));

  function restore(account: ArchivedAccount) {
    void operations.run(account.id, async () => {
      const count = external
        ? (await post<{ marked: number }>('/api/accounts/external', { ids: [account.id], on: false })).marked
        : (await post<{ restored: number }>('/api/accounts/restore', { ids: [account.id] })).restored;
      operations.refresh(account.id);
      if (!count) {
        operations.notify('该账号的归档状态已变化，请核对列表', 'info');
        return;
      }
      operations.notify(`已恢复 ${account.email} 至${!external && account.external ? '外部账号' : '账号列表'}`, 'success');
    });
  }

  return <>
    <PageHeader title={external ? '外部账号' : '已删除账号'} description={external ? '查看已标记为外部使用的账号' : '查看可恢复的软删除记录'}>
      <RefreshButton disabled={archive.isFetching} onRefresh={() => archive.refetch()} />
    </PageHeader>
    <Panel>
      <div className="actions justify-between border-b border-line px-4 py-3">
        <input type="search" className="field max-w-72" placeholder="搜索邮箱 / 备注 / 母号" aria-label="搜索归档账号"
          autoComplete="off" value={search} onChange={event => setSearch(event.target.value)} />
        <span className="muted text-xs tabular-nums">{rows.length} 个账号</span>
      </div>
      {archive.error && <div className="p-3"><Notice tone="danger">{errorMessage(archive.error)}</Notice></div>}
      {archive.isPending ? <Loading>正在读取归档账号…</Loading> : rows.length ? <div className="table-scroll">
        <table className="data-table min-w-[620px]">
          <thead><tr>
            <th scope="col">账号</th><th scope="col">归属</th><th scope="col">账号状态</th>
            <th scope="col">{external ? '标记时间' : '删除时间'}</th><th scope="col">操作</th>
          </tr></thead>
          <tbody>{rows.map(account => <tr key={account.id}>
            <td><span className="font-semibold wrap-anywhere">{account.email}</span>
              {account.label && <div className="muted text-xs wrap-anywhere">{account.label}</div>}</td>
            <td><Badge>{roleLabels[account.role]}</Badge>
              {account.parentEmail && <div className="muted mt-1 text-xs wrap-anywhere">{account.parentEmail}</div>}</td>
            <td><StatusBadge account={account} /></td>
            <td className="muted text-xs whitespace-nowrap">{clock(external ? account.externalAt : account.deletedAt)}</td>
            <td><Button className="text-xs" onClick={() => restore(account)} loading={operations.pending.has(account.id)}
              loadingLabel="正在恢复…">{external ? '拉回账号列表' : account.external ? '恢复至外部账号' : '恢复账号'}</Button></td>
          </tr>)}</tbody>
        </table>
      </div> : !archive.error && <Empty>{query ? '没有符合搜索条件的账号' : external ? '暂无外部账号' : '暂无已删除账号'}</Empty>}
    </Panel>
  </>;
}
