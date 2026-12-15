import { useQuery } from '@tanstack/react-query';
import { Download, Plus, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ApiError, errorMessage } from '../api';
import { PushDialog } from '../resources/PushDialog';
import { useChannels } from '../system/channels';
import { useSession, useUsers } from '../system/session';
import { Badge, Button, Empty, Loading, Notice, PageHeader, Panel, RefreshButton } from '../ui';
import { AccountDrawer } from './AccountDrawer';
import { AssignMasterDialog, ImportDialog, TextExportDialog } from './AccountDialogs';
import {
  AccountFlags, InviteBadge, LatestActivity, PoolAccountLink, QrActions, StatusBadge, SubscriptionBadge,
  TotpButton, clock, familyLabels, paymentLabels, proxyInfoLine, roleLabels, useCopy
} from './account-display';
import { batchFeedback, post, readAccounts, useAccountOperations } from './account-requests';
import type { AccountOperations } from './account-requests';
import {
  accountStatusFilters, batchLabels, batchRequest, buildAccountIndex, closeRemovedAccount, isDeadOrVerification,
  isMarkedDead, isRelatedChild, readAccountFilters, selectedRows, visibleAccounts
} from './model';
import type { Account, AccountKind, AccountIndex, BatchAction, RemovalTarget } from './model';

const listActions: BatchAction[] = ['launch', 'login', 'close', 'verify', 'payments', 'shellunlock', 'agauth'];

type DialogState =
  | { view: 'import'; kind: AccountKind }
  | { view: 'export'; ids: string[] }
  | { view: 'push'; ids: string[] }
  | { view: 'assign'; ids: string[] };

function useFilterPreference(key: string) {
  const [value, setValue] = useState(() => {
    try { return localStorage.getItem(key) !== '0'; }
    catch { return true; }
  });
  function update(next: boolean) {
    setValue(next);
    try { localStorage.setItem(key, next ? '1' : '0'); }
    catch { /* Preferences still work for this session. */ }
  }
  return [value, update] as const;
}

function describeTargets(targets: RemovalTarget[]) {
  const limit = 6;
  const preview = targets.slice(0, limit).map(account => account.email).join('\n');
  return targets.length > limit ? `${preview}\n…共 ${targets.length} 个账号` : preview;
}

function accountChannel(account: Account | undefined, names: ReadonlyMap<string, string>) {
  const id = account?.channelUserId || account?.channelId;
  return id && (names.get(id) || id);
}

function AccountRow({ account, parent, childCount, channel, importer, checked, onChecked, onDetails, onDead, operations }: {
  account: Account;
  parent?: Account;
  childCount: number;
  channel?: string;
  importer?: string;
  checked: boolean;
  onChecked: (checked: boolean) => void;
  onDetails: () => void;
  onDead: () => void;
  operations: AccountOperations;
}) {
  const copy = useCopy();
  const isMaster = account.role === 'master';
  const dead = isMarkedDead(account);
  const busy = operations.pending.has(account.id);
  const family = account.inspect?.family;
  const familyBadge = family?.state ? familyLabels[family.state] : undefined;
  const payments = account.inspect?.payments;
  const payment = payments?.state ? paymentLabels[payments.state] : undefined;
  const fingerprint = account.fingerprint;

  return <tr className="align-top">
    <td><input type="checkbox" aria-label={`选择 ${account.email}`} checked={checked} onChange={event => onChecked(event.target.checked)} /></td>
    <td>
      <button type="button" onClick={() => void copy(account.email, '邮箱')} title="复制邮箱" className="text-link block max-w-64 text-start font-semibold wrap-anywhere">{account.email}</button>
      {(account.password || account.hasTotp) && <div className="flex flex-wrap items-center gap-x-1.5">
        {account.password && <>
          <span className="max-w-40 break-all font-mono text-xs text-muted">{account.password}</span>
          <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" onClick={() => void copy(account.password || '', '密码')} title="复制密码">复制密码</Button>
        </>}
        {account.hasTotp && <TotpButton id={account.id} />}
      </div>}
      {account.label && <span className="muted block max-w-56 text-xs wrap-anywhere">{account.label}</span>}
      {channel && <span className="muted block max-w-56 text-xs wrap-anywhere">渠道 {channel}</span>}
    </td>
    <td>
      <div className="actions gap-1"><StatusBadge account={account} /><AccountFlags account={account} /></div>
      <div className="muted mt-1 text-xs">{clock(account.statusAt)}</div>
      <QrActions account={account} operations={operations} />
    </td>
    <td>
      <div className="grid gap-1.5 text-xs">
        {isMaster ? <>
          <div className="actions gap-1">
            <SubscriptionBadge account={account} />
            {family && <span title={family.detail}><Badge tone={familyBadge?.tone}>{family.state === 'manager'
              ? `家庭 ${family.memberCount == null ? '?' : family.memberCount + 1}/6`
              : familyBadge?.label || '家庭未知'}</Badge></span>}
            {payment && <span title={payments?.detail}><Badge tone={payment.tone}>{payments?.state === 'closed_or_none' ? '付款已关' : payment.label}</Badge></span>}
          </div>
          {childCount > 0 && <Link to={`/accounts/children?parent=${encodeURIComponent(account.id)}`} className="text-link w-fit">{childCount} 个子号</Link>}
        </> : <>
          <div className="actions gap-1">
            <Badge>{roleLabels[account.role]}</Badge>
            <InviteBadge state={account.inviteState} />
            <SubscriptionBadge account={account} parent={parent} />
          </div>
          {account.parentId ? <Link to={`/accounts/masters?account=${encodeURIComponent(account.parentId)}`} className="text-link w-fit wrap-anywhere">{parent?.email || account.parentEmail || '查看母号'}</Link>
            : <span className="muted">未划分</span>}
          <PoolAccountLink account={account} />
        </>}
      </div>
    </td>
    <td>
      <div className="grid min-w-28 gap-1 text-xs">
        {account.poolContainerId ? <span className="muted">池容器代理</span> : account.proxy
          ? <span className="max-w-44 wrap-anywhere" title={account.proxyMasked || undefined}>{account.proxyInfo ? proxyInfoLine(account.proxyInfo) : account.proxyMasked || '已配置'}</span>
          : <span className="muted">直连</span>}
        {(fingerprint?.platform || fingerprint?.screen) && <span>{[fingerprint.platform, fingerprint.screen].filter(Boolean).join(' · ')}</span>}
        {(fingerprint?.timezone || fingerprint?.locale) && <span className="muted">{[fingerprint.timezone, fingerprint.locale].filter(Boolean).join(' · ')}</span>}
      </div>
    </td>
    {importer && <td className="min-w-24 text-xs wrap-anywhere">{importer}</td>}
    <td><LatestActivity account={account} /></td>
    <td>
      <div className="actions max-w-60 gap-1">
        <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={busy} onClick={() => void operations.queue(account.id, account.live ? 'close' : 'launch')}>{account.live ? '关闭' : '启动'}</Button>
        <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={busy} onClick={() => void operations.queue(account.id, 'login')}>登录</Button>
        <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={busy} onClick={() => void operations.queue(account.id, 'shellunlock')}>GCP 验证</Button>
        {!isMaster && <Button variant="quiet" className="min-h-7 px-2 py-0.5 text-xs" disabled={busy} onClick={onDead}>{dead ? '恢复' : '标死'}</Button>}
        <Button variant="quiet" className="min-h-7 px-2 py-0.5 text-xs" onClick={onDetails}>详情</Button>
      </div>
    </td>
  </tr>;
}

function AccountsTable({ rows, kind, index, channelNames, importerNames, picked, hideDead, operations, onChecked, onAll, onDetails, onDead }: {
  rows: Account[]; kind: AccountKind; index: AccountIndex; picked: ReadonlySet<string>; hideDead: boolean; operations: AccountOperations;
  channelNames: ReadonlyMap<string, string>;
  importerNames?: ReadonlyMap<string, string>;
  onChecked: (id: string, checked: boolean) => void; onAll: (checked: boolean) => void;
  onDetails: (id: string) => void; onDead: (account: Account) => void;
}) {
  const all = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (all.current) all.current.indeterminate = picked.size > 0 && picked.size < rows.length;
  }, [picked.size, rows.length]);
  const counts = useMemo(() => new Map(index.masters.map(({ master, children }) => [
    master.id,
    hideDead && children.length ? children.filter(child => !isDeadOrVerification(child)).length : master.slots?.used ?? children.length
  ])), [index, hideDead]);

  return <div className="table-scroll"><table className="data-table min-w-[920px]">
    <thead>
      <tr>
        <th scope="col" className="w-10"><input ref={all} type="checkbox" aria-label="选择全部可见账号" checked={rows.length > 0 && picked.size === rows.length} disabled={!rows.length} onChange={event => onAll(event.target.checked)} /></th>
        <th scope="col">账号</th><th scope="col">运行状态</th>
        <th scope="col">{kind === 'masters' ? '订阅与家庭' : '归属与邀请'}</th>
        <th scope="col">代理与指纹</th>{importerNames && <th scope="col">导入人</th>}
        <th scope="col">最近操作</th><th scope="col">操作</th>
      </tr>
    </thead>
    <tbody>
      {rows.map(account => <AccountRow key={account.id} account={account}
        parent={account.parentId ? index.byId.get(account.parentId) : undefined}
        channel={accountChannel(account, channelNames)}
        importer={importerNames && (account.importedBy ? importerNames.get(account.importedBy) || account.importedBy : '系统')}
        childCount={counts.get(account.id) ?? 0} checked={picked.has(account.id)} operations={operations}
        onChecked={checked => onChecked(account.id, checked)} onDetails={() => onDetails(account.id)} onDead={() => onDead(account)} />)}
    </tbody>
  </table></div>;
}

export function AccountsPage({ kind }: { kind: AccountKind }) {
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const [hideDead, setHideDead] = useFilterPreference('foogle-hide-dead');
  const [hideNoSub, setHideNoSub] = useFilterPreference('foogle-hide-nosub');
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState<DialogState>();
  const [removedIds, setRemovedIds] = useState<string[]>();
  const [importBatch, setImportBatch] = useState<string>();
  const [cleanupErrors, setCleanupErrors] = useState<string[]>([]);
  const operations = useAccountOperations();
  const snapshot = useQuery({ queryKey: ['accounts'], queryFn: ({ signal }) => readAccounts(signal) });
  const channels = useChannels();
  const channelNames = useMemo(() => new Map(channels.data?.channels.map(channel => [channel.id, channel.email])), [channels.data]);
  const index = useMemo(() => buildAccountIndex(snapshot.data), [snapshot.data]);
  const session = useSession();
  const me = session.data?.user;
  const canReadImporters = session.data?.caps?.usersRead === true;
  const users = useUsers(canReadImporters);
  const importerNames = useMemo(() => {
    if (!canReadImporters) return undefined;
    const names = new Map(users.data?.users.map(user => [user.id, user.email]));
    for (const { importedBy } of index.accounts) {
      if (importedBy && !names.has(importedBy)) names.set(importedBy, importedBy);
    }
    return names;
  }, [canReadImporters, users.data, index]);
  const filter = useMemo(() => readAccountFilters(params), [params]);
  /* 视野切换（2026-12-14 用户裁决）：「仅我名下 / 全局视野」任何管理员都能切——
     admin 缺席参数默认圈自己，super 缺席即全局；importedBy=mine 解析为当前登录人，
     importedBy=all 显式全局，importedBy=<id> 看某个具体导入人。 */
  const importerParam = !canReadImporters ? undefined
    : filter.importedBy === 'all' || (!filter.importedBy && me?.role !== 'admin') ? 'all'
    : filter.importedBy === 'mine' ? me?.id
    : filter.importedBy || me?.id;
  const rows = useMemo(() => visibleAccounts(index, kind, {
    ...filter, importedBy: importerParam, search, hideDead, hideNoSub,
  }), [index, kind, importerParam, filter, search, hideDead, hideNoSub]);
  const importers = importerNames ? [...importerNames].sort(([, a], [, b]) => a.localeCompare(b)) : [];
  const picked = selectedRows(rows, selected);
  const pickedIds = picked.map(account => account.id);
  const pickedSet = new Set(pickedIds);
  const eligible = picked.filter(isRelatedChild);
  const masters = index.masters.map(({ master }) => master);
  const pushSelection = dialog?.view === 'push' ? picked.filter(account => dialog.ids.includes(account.id)) : [];
  const detailId = params.get('account');
  const childPage = kind === 'children';
  const allDead = picked.length > 0 && picked.every(isMarkedDead);
  const batchBusy = operations.pending.has('batch');
  const removing = operations.pending.has('remove');
  const filterHidesDead = hideDead && !filter.showDead;

  useEffect(() => {
    setSelected(previous => {
      const remaining = selectedRows(rows, previous);
      return remaining.length === previous.size ? previous : new Set(remaining.map(account => account.id));
    });
  }, [rows]);

  useEffect(() => {
    if (!removedIds) return;
    const next = closeRemovedAccount(params, removedIds);
    if (next) setParams(next, { replace: true });
    setRemovedIds(undefined);
  }, [params, removedIds, setParams]);

  function setParam(key: string, value?: string, replace = false) {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    }, { replace });
  }

  function check(id: string, checked: boolean) {
    setSelected(previous => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function clearSelected(ids: string[]) {
    setSelected(previous => {
      const next = new Set(previous);
      for (const id of ids) next.delete(id);
      return next;
    });
  }

  function submitBatch(action: BatchAction) {
    const body = batchRequest(action, rows, pickedSet);
    if (!body) return;
    if (action === 'familyremove' && !window.confirm(
      `将这 ${eligible.length} 个子号踢出家庭组，或取消待处理的邀请？\n\n${describeTargets(eligible)}\n\n成员将失去家庭共享权益。`
    )) return;
    void operations.run('batch', async () => {
      const result = await post<{ queued: number; skipped?: number }>('/api/batch', body);
      operations.refresh();
      operations.notify(batchFeedback(batchLabels[action], result), result.queued ? 'success' : 'warning');
    });
  }

  function remove(targets: RemovalTarget[], role: AccountKind) {
    if (!targets.length) return;
    const deleteMaster = role === 'masters';
    const joined = targets.filter(account => account.inviteState === 'joined').length;
    const explanation = deleteMaster ? '这些母号下的子号会解除关联并转为独立号。'
      : '账号将移至「已删除账号」，可以恢复。'
        + (joined ? `其中 ${joined} 个账号仍标为已加入家庭，可用「踢出家庭」处理 Google 家庭组成员资格。` : '');
    if (!window.confirm(`${deleteMaster ? '删除母号' : '移除子号'}（${targets.length}）？\n\n${describeTargets(targets)}\n\n${explanation}`)) return;

    const ids = targets.map(account => account.id);
    void operations.run('remove', async () => {
      setCleanupErrors([]);
      const result = await post<{ removed: number; envs?: { deletedWindows: number; errors: string[] } }>('/api/accounts/delete', {
        ids, ...(deleteMaster ? {} : { soft: true })
      });
      clearSelected(ids);
      setRemovedIds(ids);
      operations.refresh();
      const errors = result.envs?.errors ?? [];
      setCleanupErrors(errors);
      const windows = result.envs?.deletedWindows ? ` · 已清理 ${result.envs.deletedWindows} 个窗口` : '';
      operations.notify(`已${deleteMaster ? '删除' : '移除'} ${result.removed} 个账号${windows}`, errors.length ? 'warning' : 'success');
    });
  }

  function markDead(ids: string[], dead: boolean, key = 'mark-dead') {
    if (!ids.length) return;
    void operations.run(key, async () => {
      const result = await post<{ updated: number }>('/api/accounts/mark-dead', { ids, dead });
      if (dead) clearSelected(ids);
      operations.refresh();
      operations.notify(dead ? `已标记 ${result.updated} 个死号` : `已恢复 ${result.updated} 个账号`, 'success');
    });
  }

  function exportCpa() {
    if (!pickedIds.length) return;
    void operations.run('cpa', async () => {
      let result: { file?: { name: string; content: string }; zip?: string; count: number; skipped?: { email: string; reason: string }[] };
      try {
        result = await post('/api/export-cpa', { ids: pickedIds });
      } catch (error) {
        if (error instanceof ApiError && Array.isArray(error.payload.skipped)) {
          operations.notify(`导出 CPA 失败 · ${error.message}（跳过 ${error.payload.skipped.length} 个）`, 'danger');
          return;
        }
        throw error;
      }
      const file = result.file;
      if (!file && !result.zip) throw new Error('后端未返回 CPA 文件');
      const blob = file ? new Blob([file.content], { type: 'application/json' })
        : new Blob([Uint8Array.from(atob(result.zip || ''), char => char.charCodeAt(0))], { type: 'application/zip' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = file?.name || `cpa-antigravity-${result.count}.zip`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      operations.notify(`已导出 ${result.count} 个 CPA 凭证${result.skipped?.length ? `，跳过 ${result.skipped.length} 个` : ''}`, 'success');
    });
  }

  const parent = filter.parentId ? index.byId.get(filter.parentId) : undefined;
  const poolName = filter.poolId && rows.find(row => row.poolContainerId === filter.poolId)?.poolContainerName;

  return <>
    <PageHeader title={childPage ? '子号管理' : '母号管理'} description={childPage ? '查看归属、邀请状态与池容器会话' : '查看账号会话、订阅和家庭组状态'}>
      <RefreshButton disabled={snapshot.isFetching} onRefresh={() => snapshot.refetch()} />
      <Button disabled={snapshot.isPending} onClick={() => setDialog({ view: 'export', ids: pickedIds })}><Download size={15} aria-hidden="true" />导出</Button>
      <Button variant="primary" onClick={() => setDialog({ view: 'import', kind })}><Plus size={15} aria-hidden="true" />{childPage ? '导入子号' : '导入母号'}</Button>
    </PageHeader>

    {importBatch && <div className="mb-4"><Notice tone="success">
      <span className="actions">导入流水线已入队 <Link className="text-link" to={`/tasks?batch=${encodeURIComponent(importBatch)}`}>查看本批任务</Link>
        <Button variant="quiet" className="min-h-7 px-2 py-0.5 text-xs" onClick={() => setImportBatch(undefined)}>关闭提示</Button></span>
    </Notice></div>}
    {cleanupErrors.length > 0 && <div className="mb-4"><Notice tone="warning">
      <span>部分浏览器窗口清理失败</span>
      <ul className="my-2 list-disc ps-4 text-xs">{cleanupErrors.map((error, index) => <li key={index}>{error}</li>)}</ul>
      <Button variant="quiet" className="text-xs" onClick={() => setCleanupErrors([])}>关闭提示</Button>
    </Notice></div>}

    <Panel>
      <div className="grid gap-3 border-b border-line px-4 py-3.5">
        <div className="actions">
          <div className="relative w-full max-w-72">
            <Search size={15} className="pointer-events-none absolute top-2.5 left-2.5 text-muted" aria-hidden="true" />
            <input type="search" className="field pl-8" aria-label="搜索邮箱、备注或代理" placeholder="搜索邮箱 / 备注 / 代理" autoComplete="off" value={search} onChange={event => setSearch(event.target.value)} />
          </div>
          <select className="field w-auto max-w-full" aria-label="账号状态" value={filter.status || ''} onChange={event => setParam('status', event.target.value)}>
            <option value="">全部状态</option>
            {Object.entries(accountStatusFilters).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          {canReadImporters && me && <>
            <Button className="text-xs" aria-pressed={importerParam === me.id} onClick={() => setParam('importedBy', 'mine')}>仅我名下</Button>
            <Button className="text-xs" aria-pressed={importerParam === 'all'} onClick={() => setParam('importedBy', 'all')}>全局视野</Button>
          </>}
          {importerNames && <select className="field w-auto max-w-full" aria-label="导入人"
            value={importerParam || 'all'} onChange={event => setParam('importedBy', event.target.value || undefined)}>
            <option value="all">全部导入人</option><option value="none">系统自动建档</option>
            {importerParam && importerParam !== 'all' && importerParam !== 'none' && !importerNames.has(importerParam)
              && <option value={importerParam}>{importerParam}</option>}
            {importers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>}
          <Button className="text-xs" aria-pressed={hideNoSub} onClick={() => setHideNoSub(!hideNoSub)}>隐藏无订阅／封禁母号</Button>
          {childPage && <Button className="text-xs" aria-pressed={filterHidesDead} onClick={() => {
            if (filter.showDead) setParam('showDead', undefined, true);
            setHideDead(!filterHidesDead);
          }}>隐藏死号／人机</Button>}
          <span className="muted ml-auto text-xs tabular-nums">{rows.length} 个账号</span>
        </div>
        {(filter.parentId || filter.poolId || filter.deadOnly || filter.role) && <div className="actions">
          {filter.parentId && <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" onClick={() => setParam('parent')}>母号 {parent?.email || filter.parentId} ×</Button>}
          {filter.poolId && <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" onClick={() => setParam('pool')}>池容器 {poolName || filter.poolId} ×</Button>}
          {filter.deadOnly && <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" onClick={() => setParam('health')}>标记死号 ×</Button>}
          {filter.role && <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" onClick={() => setParam('role')}>{roleLabels[filter.role]} ×</Button>}
        </div>}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-2.5">
        <Badge tone={picked.length ? 'info' : 'neutral'}>{picked.length ? `已选 ${picked.length} 个` : `批量作用于当前可见的 ${rows.length} 个`}</Badge>
        <div className="actions gap-1" aria-label="批量操作">
          {listActions.map(action => <Button className="min-h-7 px-2 py-0.5 text-xs" key={action} disabled={!rows.length || batchBusy} onClick={() => submitBatch(action)}>{batchLabels[action]}</Button>)}
          {childPage && <>
            <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={!picked.length || batchBusy} onClick={() => setDialog({ view: 'assign', ids: pickedIds })}>划分母号</Button>
            <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={!eligible.length || batchBusy} onClick={() => submitBatch('family')}>邀请并加入</Button>
            <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={!eligible.length || batchBusy} onClick={() => submitBatch('familyremove')}>踢出家庭</Button>
          </>}
          <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={!picked.length} onClick={exportCpa}
            loading={operations.pending.has('cpa')} loadingLabel="正在导出…">导出 CPA</Button>
          <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={!picked.length} onClick={() => setDialog({ view: 'push', ids: pickedIds })}>推送账号</Button>
          <Button className="min-h-7 px-2 py-0.5 text-xs" disabled={!picked.length || operations.pending.has('mark-dead')} onClick={() => markDead(pickedIds, !allDead)}>{allDead ? '解除死号' : '标死号'}</Button>
          <Button variant="danger" className="min-h-7 px-2 py-0.5 text-xs" disabled={!picked.length} onClick={() => remove(picked, kind)}
            loading={removing} loadingLabel={childPage ? '正在移除…' : '正在删除…'}>{childPage ? '移除子号' : '删除母号'}</Button>
        </div>
      </div>

      {snapshot.error && <div className="p-3"><Notice tone="danger">{errorMessage(snapshot.error)}</Notice></div>}
      {snapshot.isPending ? <Loading>正在读取账号…</Loading> : rows.length ? <AccountsTable rows={rows} kind={kind}
        index={index} channelNames={channelNames} importerNames={importerNames} picked={pickedSet} operations={operations} hideDead={filterHidesDead}
        onChecked={check} onAll={checked => setSelected(new Set(checked ? rows.map(account => account.id) : []))}
        onDetails={id => setParam('account', id)} onDead={account => markDead([account.id], !isMarkedDead(account), account.id)} />
        : !snapshot.error && <Empty>{index.accounts.length ? '没有符合当前筛选条件的账号' : '暂无账号'}</Empty>}
    </Panel>
    {detailId && <AccountDrawer key={detailId} id={detailId} fallback={index.byId.get(detailId)} index={index} operations={operations}
      channelNames={channelNames} importerNames={importerNames}
      hideDead={filterHidesDead} onClose={() => setParam('account', undefined, true)}
      onRemove={remove} onDead={markDead} />}
    {dialog?.view === 'import' && <ImportDialog kind={dialog.kind}
      onClose={() => setDialog(undefined)} onImported={batch => { setImportBatch(batch); operations.refresh(); }} />}
    {dialog?.view === 'export' && <TextExportDialog ids={dialog.ids} masters={masters} onClose={() => setDialog(undefined)}
      onMarked={ids => { clearSelected(ids); setRemovedIds(ids); operations.refresh(); }} />}
    {dialog?.view === 'push' && <PushDialog accounts={pushSelection} onClose={() => setDialog(undefined)} onPushed={() => operations.refresh()} />}
    {dialog?.view === 'assign' && <AssignMasterDialog ids={dialog.ids} masters={masters}
      onClose={() => setDialog(undefined)} onAssigned={() => { clearSelected(dialog.ids); operations.refresh(); }}
      validate={() => dialog.ids.every(id => pickedSet.has(id))} />}
  </>;
}
