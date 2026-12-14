import { queryOptions, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Plus } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { Badge, Button, Dialog, Empty, Loading, Notice, PageHeader, Panel, RefreshButton, useFeedback } from '../ui';
import type { Tone } from '../ui';
import { assignmentFeedback, proxyFilter, proxyPoolOwners, proxyRows, proxyStatuses, selectedProxyIds } from './proxyModel';
import type { Assignment, ProxyStatus } from './proxyModel';

type ProxyEntry = {
  id: string;
  masked: string;
  status: ProxyStatus;
  info: { exitIp?: string; country?: string; ms?: number; error?: string } | null;
  assignedTo: string[];
  assignedEmail: string;
  assignedEmails: string[];
  assignedCount: number;
};

type ProxyPool = { total: number; assigned: number; free: number; bad: number; items: ProxyEntry[] };
type ProxyResponse = Omit<ProxyPool, 'items'> & { items: Array<ProxyEntry & { url?: string }> };

type Operation =
  | { kind: 'assign' }
  | { kind: 'check-all' }
  | { kind: 'import'; text: string }
  | { kind: 'check' | 'unassign' | 'delete'; ids: string[] };

type Outcome = {
  snapshot: ProxyPool;
  message: string;
  tone: Tone;
  invalidLines?: Array<{ line: number; reason: string }>;
};

const operationNames = {
  assign: '补齐分配',
  'check-all': '全池体检',
  check: '代理体检',
  unassign: '解绑代理',
  delete: '删除代理',
  import: '导入代理',
};

function snapshot({ total, assigned, free, bad, items }: ProxyResponse): ProxyPool {
  return { total, assigned, free, bad, items: items.map(({ url: _url, ...entry }) => entry) };
}

const proxyQuery = queryOptions({
  queryKey: ['proxies'],
  queryFn: async ({ signal }) => snapshot(await api<ProxyResponse>('/api/proxies', { signal })),
});
const mutationKey = ['proxy-operation'];

function ProxyOwners({ proxy }: { proxy: ProxyEntry }) {
  if (!proxy.assignedCount) return <span className="muted">空闲</span>;
  const emails = proxy.assignedEmails?.length ? proxy.assignedEmails : proxy.assignedEmail ? [proxy.assignedEmail] : [];
  const pools = proxyPoolOwners(proxy.assignedTo);
  return <div className="space-y-1">
    {emails.length > 0 && <div className="break-all" title={emails.join('\n')}>
      {emails[0]}{emails.length > 1 && <span className="muted"> +{emails.length - 1}</span>}
    </div>}
    {pools.map((id) => <div key={id}>
      <Link className="text-link break-all" to={`/pools?pool=${encodeURIComponent(id)}`}>容器 {id}</Link>
    </div>)}
    {!emails.length && !pools.length && <span className="muted">已绑定 {proxy.assignedCount} 个账号</span>}
  </div>;
}

function ProxyHealth({ proxy }: { proxy: ProxyEntry }) {
  const info = proxy.info;
  if (!info) return <span className="muted">—</span>;
  const location = [info.exitIp, info.country, info.ms ? `${info.ms} ms` : ''].filter(Boolean).join(' · ');
  return <div className="space-y-1">
    {location && <p className="whitespace-nowrap">{location}</p>}
    {proxy.status === 'fail' && info.error && <p className="muted max-w-54 text-xs wrap-anywhere">{info.error}</p>}
    {!location && !(proxy.status === 'fail' && info.error) && <span className="muted">—</span>}
  </div>;
}

export function ProxiesPage() {
  const [params, setParams] = useSearchParams();
  const status = proxyFilter(params.get('status'));
  const query = useQuery(proxyQuery);
  const client = useQueryClient();
  const notify = useFeedback();
  const selectAll = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState<Set<string>>(() => new Set());
  const [importOpen, setImportOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [importIssues, setImportIssues] = useState<Pick<Outcome, 'message' | 'invalidLines'>>();
  const [deleteIds, setDeleteIds] = useState<string[]>();

  const rows = useMemo(() => proxyRows(query.data?.items ?? [], status), [query.data, status]);
  const selectedIds = selectedProxyIds(rows, selection);
  const allSelected = rows.length > 0 && selectedIds.length === rows.length;
  const partialSelection = selectedIds.length > 0 && !allSelected;
  const hasPoolSelection = rows.some(proxy => selection.has(proxy.id) && proxyPoolOwners(proxy.assignedTo).length);
  const deleteTargets = deleteIds ? selectedProxyIds(rows, new Set(deleteIds)) : [];
  const hasPoolDeleteTarget = rows.some(proxy => deleteTargets.includes(proxy.id) && proxyPoolOwners(proxy.assignedTo).length);

  useEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = partialSelection;
  }, [partialSelection]);
  useEffect(() => {
    setSelection((previous) => {
      const visible = selectedProxyIds(rows, previous);
      return visible.length === previous.size ? previous : new Set(visible);
    });
  }, [rows]);

  const operation = useMutation({
    mutationKey,
    gcTime: 0,
    mutationFn: async (request: Operation): Promise<Outcome> => {
      if (request.kind === 'assign') {
        const result = await api<Assignment & { pool: ProxyResponse }>('/api/proxies/assign', { method: 'POST', body: {} });
        return { snapshot: snapshot(result.pool), ...assignmentFeedback(result) };
      }

      if (request.kind === 'import') {
        const result = await api<ProxyResponse & {
          added: number;
          dupes: number;
          invalid: Array<{ line: number; reason: string }>;
          autoAssign: Assignment | null;
        }>('/api/proxies/import', { method: 'POST', body: { text: request.text } });
        const parts = [`新增 ${result.added} 条`];
        if (result.dupes) parts.push(`跳过 ${result.dupes} 条重复`);
        if (result.invalid.length) parts.push(`${result.invalid.length} 行无效`);
        const assignment = result.autoAssign ? assignmentFeedback(result.autoAssign) : undefined;
        if (assignment) parts.push(assignment.message);
        return {
          snapshot: snapshot(result),
          message: parts.join('，'),
          tone: result.invalid.length || assignment?.tone === 'warning' ? 'warning' : 'success',
          invalidLines: result.invalid.map(({ line, reason }) => ({ line, reason })),
        };
      }

      const ids = request.kind === 'check-all'
        ? (await client.fetchQuery({ ...proxyQuery, staleTime: 0 })).items.map((item) => item.id)
        : request.ids;
      if (!ids.length) throw new Error('没有可操作的代理');
      const options = { method: 'POST', body: { ids } };

      if (request.kind === 'check' || request.kind === 'check-all') {
        const result = await api<ProxyResponse & { alive: number; dead: number }>('/api/proxies/check', options);
        return { snapshot: snapshot(result), message: `体检完成，${result.alive} 条正常，${result.dead} 条失效`, tone: result.dead ? 'warning' : 'success' };
      }
      const latest = await client.fetchQuery({ ...proxyQuery, staleTime: 0 });
      if (latest.items.some(proxy => ids.includes(proxy.id) && proxyPoolOwners(proxy.assignedTo).length)) {
        throw new Error('选中范围包含池容器独占的代理');
      }
      if (request.kind === 'unassign') {
        const result = await api<ProxyResponse & { unassigned: number }>('/api/proxies/unassign', options);
        return { snapshot: snapshot(result), message: `已解绑 ${result.unassigned} 条代理`, tone: 'success' };
      }
      const result = await api<ProxyResponse & { removed: number }>('/api/proxies/delete', options);
      return { snapshot: snapshot(result), message: `已删除 ${result.removed} 条代理`, tone: 'success' };
    },
    onSuccess: async (result, request) => {
      client.setQueryData(proxyQuery.queryKey, result.snapshot);
      if (request.kind === 'import') {
        if (result.invalidLines?.length) {
          setImportIssues({ message: result.message, invalidLines: result.invalidLines });
        } else {
          setImportIssues(undefined);
          setDraft('');
          setImportOpen(false);
        }
      }
      if (request.kind === 'delete' || request.kind === 'unassign') {
        setSelection((previous) => new Set([...previous].filter((id) => !request.ids.includes(id))));
      }
      notify(result.message, result.tone);
      await Promise.all(['proxies', 'accounts', 'account', 'pools', 'overview'].map((key) => client.invalidateQueries({ queryKey: [key] })));
    },
    onError: (error, request) => notify(`${operationNames[request.kind]}失败，${errorMessage(error)}`, 'danger'),
  });
  const busy = useIsMutating({ mutationKey }) > 0;

  function toggleRow(id: string, checked: boolean) {
    setSelection((previous) => {
      const next = new Set(previous);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  function changeFilter(value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set('status', value);
    else next.delete('status');
    setSelection(new Set());
    setParams(next);
  }

  return <>
    <PageHeader title="代理池">
      <RefreshButton disabled={query.isFetching || busy} onRefresh={() => query.refetch()} />
      <Button onClick={() => operation.mutate({ kind: 'assign' })} disabled={busy || !query.data}>补齐分配</Button>
      <Button onClick={() => operation.mutate({ kind: 'check-all' })} disabled={busy || !query.data?.total}><Activity size={16} aria-hidden="true" />体检全池</Button>
      <Button variant="primary" onClick={() => setImportOpen(true)} disabled={busy}><Plus size={16} aria-hidden="true" />导入代理</Button>
    </PageHeader>

    <div className="grid gap-4">
      {query.isError && <Notice tone="danger">代理池加载失败，{errorMessage(query.error)}</Notice>}
      {busy && <div role="status"><Notice>{operation.variables ? `正在${operationNames[operation.variables.kind]}…` : '代理操作进行中…'}</Notice></div>}
      <Panel
        title="代理列表"
        actions={query.data && <div className="actions" aria-label="代理统计">
          <Badge>全部 {query.data.total}</Badge>
          <Badge tone="success">空闲 {query.data.free}</Badge>
          <Badge tone="info">已分配 {query.data.assigned}</Badge>
          <Badge tone={query.data.bad ? 'danger' : 'neutral'}>失效 {query.data.bad}</Badge>
        </div>}
      >
        <div className="actions border-b border-[var(--ui-line)] px-4 py-3">
          <label className="flex! items-center gap-2">
            <span className="muted">状态</span>
            <select className="field !w-auto" value={status} onChange={(event) => changeFilter(event.target.value)}>
              <option value="">全部状态</option>
              {Object.entries(proxyStatuses).map(([value, entry]) => <option key={value} value={value}>{entry.label}</option>)}
            </select>
          </label>
          <span className="muted mr-1 min-w-22 text-xs">{selectedIds.length ? `已选 ${selectedIds.length} 条` : `显示 ${rows.length} 条`}</span>
          <Button onClick={() => operation.mutate({ kind: 'check', ids: selectedIds })} disabled={busy || !selectedIds.length}>体检选中</Button>
          <Button onClick={() => operation.mutate({ kind: 'unassign', ids: selectedIds })} disabled={busy || !selectedIds.length || hasPoolSelection}>解绑选中</Button>
          <Button variant="danger" onClick={() => setDeleteIds(selectedIds)} disabled={busy || !selectedIds.length || hasPoolSelection}>删除选中</Button>
          {hasPoolSelection && <span className="muted text-xs">所选含池容器独占代理，可进行体检</span>}
        </div>

        {rows.length ? <div className="table-scroll">
          <table className="data-table min-w-205">
            <thead><tr>
              <th scope="col"><input ref={selectAll} type="checkbox" aria-label="选择当前显示的代理" checked={allSelected} disabled={busy} onChange={(event) => setSelection(event.target.checked ? new Set(rows.map((row) => row.id)) : new Set())} /></th>
              <th scope="col">代理</th>
              <th scope="col">状态</th>
              <th scope="col">出口 IP / 地区</th>
              <th scope="col">归属</th>
              <th scope="col">操作</th>
            </tr></thead>
            <tbody>{rows.map((proxy) => {
              const state = proxyStatuses[proxy.status] ?? proxyStatuses.unchecked;
              const poolOwned = proxyPoolOwners(proxy.assignedTo).length > 0;
              return <tr key={proxy.id} className={selection.has(proxy.id) ? 'bg-[var(--ui-accent-soft)]' : undefined}>
                <td><input type="checkbox" aria-label={`选择 ${proxy.masked}`} checked={selection.has(proxy.id)} disabled={busy} onChange={(event) => toggleRow(proxy.id, event.target.checked)} /></td>
                <td className="font-mono text-xs wrap-anywhere">{proxy.masked || '—'}</td>
                <td><Badge tone={state.tone}>{state.label}</Badge></td>
                <td><ProxyHealth proxy={proxy} /></td>
                <td><ProxyOwners proxy={proxy} /></td>
                <td>
                  <div className="actions flex-nowrap">
                    <Button variant="quiet" disabled={busy} onClick={() => operation.mutate({ kind: 'check', ids: [proxy.id] })}>体检</Button>
                    {poolOwned ? <Badge tone="info">容器独占</Badge> : <>
                      {proxy.assignedCount > 0 && <Button variant="quiet" disabled={busy} onClick={() => operation.mutate({ kind: 'unassign', ids: [proxy.id] })}>解绑</Button>}
                      <Button variant="danger" disabled={busy} onClick={() => setDeleteIds([proxy.id])}>删除</Button>
                    </>}
                  </div>
                </td>
              </tr>;
            })}</tbody>
          </table>
        </div> : query.isPending ? <Loading>正在加载代理…</Loading>
          : !query.isError && <Empty>{query.data?.total ? '当前状态没有代理' : '代理池为空，可从上方导入代理。'}</Empty>}
      </Panel>
    </div>

    {importOpen && <Dialog title="导入代理" onClose={() => { if (!busy) setImportOpen(false); }}>
      <form className="grid gap-3" onSubmit={(event) => {
        event.preventDefault();
        if (draft.trim() && !busy) operation.mutate({ kind: 'import', text: draft });
      }}>
        <label>代理地址（每行一条）
          <textarea className="field font-mono text-sm" rows={7} value={draft} disabled={busy} onChange={(event) => { setDraft(event.target.value); setImportIssues(undefined); }} autoComplete="off" spellCheck={false} placeholder={'socks5://user:pass@proxy.example.test:1080\nproxy.example.test:8080:user:pass'} />
        </label>
        <p className="muted text-xs">支持 HTTP 和 SOCKS。自动跳过重复项，导入后补齐账号的代理分配。</p>
        {importIssues && <Notice tone="warning"><p>{importIssues.message}</p><ul className="mt-1 space-y-1">
          {importIssues.invalidLines?.map((item) => <li key={item.line}>第 {item.line} 行，{item.reason}</li>)}
        </ul></Notice>}
        {operation.isPending && operation.variables.kind === 'import' && <div role="status"><Notice>正在导入并补齐分配…</Notice></div>}
        {operation.isError && operation.variables?.kind === 'import' && <Notice tone="danger">{errorMessage(operation.error)}</Notice>}
        <div className="actions justify-end">
          <Button onClick={() => setImportOpen(false)} disabled={busy}>关闭</Button>
          <Button type="submit" variant="primary" disabled={busy || !draft.trim()}>导入</Button>
        </div>
      </form>
    </Dialog>}

    {deleteIds && <Dialog title="删除代理" onClose={() => setDeleteIds(undefined)}>
      <p>{hasPoolDeleteTarget ? '所选范围包含池容器独占代理，请重新选择。' : deleteTargets.length ? `删除 ${deleteTargets.length} 条代理？对应账号的代理配置也会清空。` : '所选代理已不在当前列表。'}</p>
      <div className="actions mt-4 justify-end">
        <Button onClick={() => setDeleteIds(undefined)}>取消</Button>
        <Button variant="danger" disabled={busy || !deleteTargets.length || hasPoolDeleteTarget} onClick={() => {
          operation.mutate({ kind: 'delete', ids: deleteTargets });
          setDeleteIds(undefined);
        }}>确认删除</Button>
      </div>
    </Dialog>}
  </>;
}
