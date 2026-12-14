import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, errorMessage } from '../api';
import { Badge, Button, Dialog, Empty, Loading, Notice } from '../ui';
import { accountPath, post } from './account-requests';
import type { AccountOperations } from './account-requests';
import type { Account } from './model';

type RoxyWindow = {
  dirId: string;
  windowName: string;
  remark: string;
  sortNum: number | string | null;
  openStatus: number;
  hasProxy: boolean;
  boundTo: { id: string; email: string; kind: 'container' | 'personal' } | null;
};

function windowRelevance(window: RoxyWindow, email: string) {
  const name = window.windowName.toLowerCase();
  const prefix = email.split('@')[0];
  const children = /child|子号/.test(name);
  if (children && name.includes(email)) return 100;
  if (prefix.length >= 4 && name.includes(prefix)) return children ? 90 : name === email ? 40 : 75;
  return children ? 50 : name === email ? 40 : 0;
}

export function RoxyWindows({ account, operations }: { account: Account; operations: AccountOperations }) {
  const [mode, setMode] = useState<'bind' | 'unbind'>();
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState('');
  const query = useQuery({
    queryKey: ['roxy-windows'],
    queryFn: ({ signal }) => api<{ windows: RoxyWindow[] }>('/api/roxy/windows', { signal }),
    enabled: mode === 'bind',
    staleTime: 0
  });
  const busy = operations.pending.has(account.id);
  const boundWindow = account.childrenProfileName || account.childrenProfileId;
  const typed = search.trim();
  const needle = typed.toLowerCase();
  const windows = query.data?.windows ?? [];
  const chosen = windows.find(window => window.dirId === selected);
  const email = account.email.toLowerCase();
  const rows = windows.filter(window => [window.windowName, window.remark, window.dirId, window.sortNum]
    .some(value => String(value ?? '').toLowerCase().includes(needle)))
    .sort((left, right) => windowRelevance(right, email) - windowRelevance(left, email) || Number(right.sortNum) - Number(left.sortNum));

  function bind() {
    setSearch('');
    setSelected(account.childrenProfileId || '');
    setMode('bind');
  }

  function close() {
    if (!busy) setMode(undefined);
  }

  function save() {
    if (busy || (mode === 'bind' && !chosen && !typed)) return;
    const resultBody = mode === 'unbind' ? { clear: true } : {
      ...(chosen ? { dirId: chosen.dirId, windowName: chosen.windowName } : { windowName: typed }),
      syncNow: false
    };
    void operations.run(account.id, async () => {
      const result = await post<{ dirId?: string; windowName?: string }>(accountPath(account.id, 'bind-container'), resultBody);
      operations.refresh(account.id);
      operations.notify(mode === 'unbind' ? '已解绑 Roxy 窗口' : `已绑定 Roxy 窗口「${result.windowName || result.dirId}」`, 'success');
      setMode(undefined);
    });
  }

  return <>
    <div className="actions justify-between border-t border-line pt-2 text-xs">
      <span className="muted min-w-0 wrap-anywhere">{boundWindow || '未绑定 Roxy 窗口'}</span>
      <div className="actions ml-auto">
        <Button disabled={busy} onClick={bind}>{boundWindow ? '更换 Roxy 窗口' : '绑定 Roxy 窗口'}</Button>
        {boundWindow && <Button variant="danger" disabled={busy} onClick={() => setMode('unbind')}>解绑 Roxy 窗口</Button>}
      </div>
    </div>
    {mode === 'bind' && <Dialog title="绑定 Roxy 窗口" onClose={close}>
      <form className="grid gap-3" onSubmit={event => { event.preventDefault(); save(); }}>
        <label>查找窗口<input className="field" value={search} placeholder="窗口名称、备注、编号或 ID" disabled={busy}
          onChange={event => { setSearch(event.target.value); setSelected(''); }} /></label>
        {query.isPending ? <Loading>正在读取 Roxy 窗口…</Loading> : query.error ? <Notice tone="danger">{errorMessage(query.error)}</Notice> :
          rows.length ? <fieldset className="max-h-64 divide-y divide-line overflow-auto rounded-md border border-line" disabled={busy}>
            <legend className="sr-only">选择 Roxy 窗口</legend>
            {rows.map(window => <label key={window.dirId} className="flex cursor-pointer flex-wrap items-center gap-2 px-3 py-2">
              <input type="radio" name="roxy-window" checked={window.dirId === selected} onChange={() => setSelected(window.dirId)} />
              <span className="min-w-0 wrap-anywhere">{window.windowName || window.dirId}</span>
              {window.sortNum != null && <span className="muted text-xs">#{window.sortNum}</span>}
              {window.remark && <span className="muted text-xs wrap-anywhere">{window.remark}</span>}
              {window.openStatus > 0 && <Badge tone="success">运行中</Badge>}
              {window.hasProxy && <Badge>含代理</Badge>}
              {window.boundTo && <Badge tone="info">{window.boundTo.id === account.id && window.boundTo.kind === 'container'
                ? '当前绑定' : `已关联 ${window.boundTo.email}`}</Badge>}
            </label>)}
          </fieldset> : <Empty>{typed ? '没有匹配的窗口' : '没有可用的窗口'}</Empty>}
        {typed && !chosen && <p className="muted text-xs wrap-anywhere">直接绑定将按窗口名称匹配。</p>}
        <div className="actions justify-end">
          <Button disabled={busy} onClick={close}>取消</Button>
          <Button variant="primary" type="submit" disabled={!chosen && !typed} loading={busy} loadingLabel="正在绑定…">绑定窗口</Button>
        </div>
      </form>
    </Dialog>}
    {mode === 'unbind' && <Dialog title="解绑 Roxy 窗口" onClose={close}>
      <p className="wrap-anywhere">解除与窗口「{boundWindow}」的绑定？</p>
      <div className="actions mt-4 justify-end">
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="danger" loading={busy} loadingLabel="正在解绑…" onClick={save}>确认解绑</Button>
      </div>
    </Dialog>}
  </>;
}
