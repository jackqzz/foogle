import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../api';
import type { Account } from '../accounts/model';
import { Badge, Button, Dialog, Loading, Notice } from '../ui';
import type { Tone } from '../ui';
import { pushProxyModes, pushRequest, pushSummary, pushTargetReady, pushTargetsKey } from './pushModel';
import type { PushProxyMode, PushResult, PushSelection, PushTarget } from './pushModel';

const outcomes = {
  pushed: { label: '已入库', tone: 'success' },
  duplicate: { label: '已存在', tone: 'info' },
  skipped: { label: '已跳过', tone: 'neutral' },
  failed: { label: '失败', tone: 'danger' },
  unreported: { label: '未确认', tone: 'warning' },
} satisfies Record<string, { label: string; tone: Tone }>;

function PushResults({ targetName, summary }: { targetName: string; summary: ReturnType<typeof pushSummary> }) {
  return <div className="grid gap-3" aria-live="polite">
    <h3 className="font-semibold">{targetName}推送结果</h3>
    {summary.aborted && <Notice tone="warning">批次中途停止。请核对已入库账号及其余账号的结果。</Notice>}
    <div className="actions">
      {Object.entries(summary.counts).filter(([status, count]) => status !== 'unreported' || count > 0).map(([key, count]) => {
        const { label, tone } = outcomes[key as keyof typeof outcomes];
        return <Badge key={key} tone={count ? tone : 'neutral'}>{label} {count}</Badge>;
      })}
    </div>
    <ul className="max-h-60 divide-y divide-line overflow-auto rounded-md border border-line text-xs">
      {summary.rows.map(({ id, email, status, detail, remoteId, note }) => <li className="grid gap-1 px-3 py-2" key={id}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="wrap-anywhere font-medium">{email}</span>
          <Badge tone={outcomes[status].tone}>{outcomes[status].label}</Badge>
        </div>
        {remoteId && <p className="wrap-anywhere text-muted">入库编号 {remoteId}</p>}
        {detail && <p className="wrap-anywhere text-muted">{detail}</p>}
        {note && <p className="wrap-anywhere text-muted">{note}</p>}
      </li>)}
    </ul>
  </div>;
}

export function PushDialog({ accounts, onPushed, onClose }: {
  accounts: Pick<Account, 'id' | 'email' | 'agy'>[];
  onPushed: () => void;
  onClose: () => void;
}) {
  const [targetId, setTargetId] = useState('');
  const [proxyMode, setProxyMode] = useState<PushProxyMode>('keep');
  const targets = useQuery({
    queryKey: pushTargetsKey,
    queryFn: ({ signal }) => api<{ targets: PushTarget[] }>('/api/push/targets', { signal }),
  });
  const push = useMutation({
    mutationFn: async ({ body, selection, targetName }: {
      body: NonNullable<ReturnType<typeof pushRequest>>; selection: PushSelection[]; targetName: string;
    }) => {
      const result = await api<PushResult>('/api/push', { method: 'POST', body });
      return { targetName, summary: pushSummary(selection, result) };
    },
    onSuccess: () => onPushed(),
  });

  const options = targets.data?.targets ?? [];
  const target = options.find((option) => option.id === targetId);
  const selection = accounts.map(({ id, email, agy }) => ({ id, email, authorized: Boolean(agy?.refreshToken) }));
  const skipped = selection.filter((account) => !account.authorized);
  const body = pushRequest(selection, target, proxyMode);

  function close() {
    if (!push.isPending) onClose();
  }

  return <Dialog title="推送账号" onClose={close}>
    {push.isSuccess ? <>
      <PushResults {...push.data} />
      <div className="actions mt-4 justify-end"><Button onClick={close}>完成</Button></div>
    </> : <form className="grid gap-4" onSubmit={(event) => {
      event.preventDefault();
      if (body && target && targets.isSuccess && !push.isPending && !targets.isFetching) {
        push.mutate({ body, selection, targetName: target.name });
      }
    }}>
      <div className="actions">
        <Badge>已选 {selection.length}</Badge>
        <Badge tone="info">可推送 {selection.length - skipped.length}</Badge>
        {!!skipped.length && <Badge tone="warning">缺授权 {skipped.length}</Badge>}
      </div>
      {!selection.length && <Notice tone="warning">请在账号列表中勾选要推送的账号。</Notice>}
      {skipped.length > 0 && <details className="rounded-md border border-line px-3 py-2">
        <summary className="cursor-pointer text-xs">查看将跳过的未授权账号（{skipped.length}）</summary>
        <ul className="mt-2 max-h-32 space-y-1 overflow-auto text-xs text-muted">
          {skipped.map(({ id, email }) => <li key={id} className="wrap-anywhere">{email}</li>)}
        </ul>
      </details>}
      {targets.isPending && <Loading>正在读取推送目标…</Loading>}
      {targets.isError && <Notice tone="danger">推送目标读取失败，{errorMessage(targets.error)}</Notice>}
      {targets.isSuccess && !options.some(pushTargetReady) && <Notice tone="warning">
        暂无可用的推送目标。请在<Link className="text-link" to="/settings">运行设置</Link>中启用目标并配置地址和凭据。
      </Notice>}
      {options.some(pushTargetReady) && <fieldset disabled={push.isPending} className="grid min-w-0 gap-3">
        <label>推送目标<select className="field" value={target?.id ?? ''} onChange={(event) => {
          setTargetId(event.currentTarget.value);
          push.reset();
        }}>
          <option value="">选择推送目标</option>
          {options.map((option) => <option value={option.id} key={option.id} disabled={!pushTargetReady(option)}>
            {option.name}{!option.enabled ? '（已停用）' : !pushTargetReady(option) ? '（配置未完成）' : ''}
          </option>)}
        </select></label>
        <label>出口代理<select className="field" value={proxyMode} onChange={(event) => {
          setProxyMode(event.currentTarget.value as PushProxyMode);
          push.reset();
        }}>
          {Object.entries(pushProxyModes).map(([mode, label]) => <option value={mode} key={mode}>{label}</option>)}
        </select></label>
        <p className="text-xs text-muted">确认后，所选账号的邮箱和授权凭证将发送到该目标。代理随上方选择一并处理。</p>
      </fieldset>}
      {push.isError && <Notice tone="danger">推送失败，{errorMessage(push.error)}</Notice>}
      <div className="actions justify-end">
        <Button disabled={push.isPending} onClick={close}>取消</Button>
        <Button variant="primary" type="submit" disabled={!body || !targets.isSuccess || targets.isFetching}
          loading={push.isPending} loadingLabel="正在推送…">确认推送</Button>
      </div>
    </form>}
  </Dialog>;
}
