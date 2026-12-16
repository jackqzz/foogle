import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, PropsWithChildren, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { sameGoogleAccount } from '../../../src/util/gmail.js';
import { checkQrFlow } from '../../../public/qr-check.js';
import { ApiError, api, errorMessage } from '../api';
import { useJobs } from '../live';
import { configKey } from '../resources/settingsModel';
import type { SettingsResponse } from '../resources/settingsModel';
import { Badge, Button, Dialog, Loading, Notice, Panel } from '../ui';
import type { Tone } from '../ui';
import {
  AccountFlags, HistoryOutcome, InviteBadge, PoolAccountLink, QrActions, StatusBadge, SubscriptionBadge, TotpButton,
  clock, familyLabels, gcpStatus, paymentLabels, proxyInfoLine, roleLabels, shellLabels, useCopy
} from './account-display';
import { accountPath, actionLabel, batchFeedback, post } from './account-requests';
import type { AccountOperations, BatchResult } from './account-requests';
import { SupplementDialog } from './AccountDialogs';
import { PullChildrenDialog } from './PullChildrenDialog';
import { RoxyWindows } from './RoxyWindows';
import { isMarkedDead, isRelatedChild } from './model';
import type { Account, AccountEvidence, AccountIndex, AccountKind, AccountProxyInfo, AccountRosterMember, AgyQuota, AgyRequestProbe, FamilyMember, RemovalTarget } from './model';

type FamilyTarget = Pick<Account, 'id' | 'email'>;

interface DrawerHandlers {
  operations: AccountOperations;
  onRemove: (rows: RemovalTarget[], kind: AccountKind) => void;
  onDead: (ids: string[], dead: boolean, key?: string) => void;
}

function DrawerSection({ title, children, actions }: PropsWithChildren<{ title: string; actions?: ReactNode }>) {
  return <Panel title={title} actions={actions}><div className="grid gap-3 px-4 py-3">{children}</div></Panel>;
}

function Info({ label, children }: PropsWithChildren<{ label: string }>) {
  if (children === undefined || children === null || children === '') return null;
  return <div className="grid grid-cols-[minmax(5.5rem,auto)_1fr] items-start gap-x-3 text-sm">
    <dt className="muted text-xs">{label}</dt><dd className="min-w-0 wrap-anywhere">{children}</dd>
  </div>;
}

function ActionGroup({ label, children }: PropsWithChildren<{ label: string }>) {
  return <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start">
    <span className="muted min-w-20 text-xs sm:pt-2">{label}</span><div className="actions gap-1">{children}</div>
  </div>;
}

function queueFamily(operations: AccountOperations, masterId: string, action: 'family' | 'familyremove', targets: FamilyTarget[]) {
  if (!targets.length) return;
  const childIds = targets.map(target => target.id);
  if (action === 'familyremove') {
    const names = targets.slice(0, 6).map(target => target.email).join('\n');
    const extra = targets.length > 6 ? `\n…共 ${targets.length} 个子号` : '';
    if (!window.confirm(`将这些子号踢出家庭组或取消待处理的邀请？\n\n${names}${extra}\n\n成员将失去家庭共享权益。`)) return;
    void operations.queue(masterId, action, { childIds });
    return;
  }
  const invitees = targets.map(target => target.email.trim().toLowerCase());
  void operations.queue(masterId, action, { childIds, invitees, explicitInvitees: true });
}

function AccountActions({ account, operations, onRemove, onDead }: DrawerHandlers & { account: Account }) {
  const { id, role, parentId } = account;
  const isMaster = role === 'master';
  const busy = operations.pending.has(id) || (parentId ? operations.pending.has(parentId) : false);
  const deleting = operations.pending.has('remove');
  const dead = isMarkedDead(account);
  const joined = account.inviteState === 'joined';
  const screenChecks = role === 'child' && Boolean(account.parentId || account.poolContainerId);

  function action(name: string, label: string) {
    return <Button disabled={busy} onClick={() => void operations.queue(id, name)}>{label}</Button>;
  }

  function direct(name: 'focus' | 'proxy-check') {
    void operations.run(id, async () => {
      try {
        const result = await post<{ detail?: string; info?: AccountProxyInfo }>(accountPath(id, name), {});
        operations.notify(name === 'focus' ? result.detail || '已置前' : proxyInfoLine(result.info) || '代理连通', 'success');
      } catch (error) {
        if (name !== 'proxy-check' || !(error instanceof ApiError) || !error.payload.info) throw error;
        operations.notify(proxyInfoLine(error.payload.info as AccountProxyInfo) || '代理不通', 'warning');
      } finally {
        operations.refresh(id);
      }
    });
  }

  function changePool() {
    const unassign = Boolean(account.poolContainerId);
    void operations.run(id, async () => {
      try {
        const result = await post<{ results?: { ok: boolean; poolName?: string; detail?: string }[]; count?: number }>(
          unassign ? '/api/pool/unassign' : '/api/pool/assign', { ids: [id] });
        const first = result.results?.[0];
        if (unassign) {
          operations.notify('已出池', 'success');
        } else {
          operations.notify(first?.ok ? `已入池 ${first.poolName || ''}` : first?.detail || '入池失败', first?.ok ? 'success' : 'danger');
        }
      } catch (error) {
        if (!(error instanceof ApiError) || !Array.isArray(error.payload.results)) throw error;
        const detail = error.payload.results[0]?.detail;
        operations.notify(typeof detail === 'string' ? detail : '入池失败', 'danger');
      } finally {
        operations.refresh(id);
      }
    });
  }

  return <DrawerSection title="操作">
    <ActionGroup label="会话">
      {action('launch', '启动')}{action('close', '关闭')}
      <Button disabled={busy} onClick={() => direct('focus')}>置前</Button>
      {!isMaster && account.poolContainerId && action('containerscan', '扫描池登录态')}
    </ActionGroup>
    <ActionGroup label="登录检查">
      {action('login', '登录')}{action('verify', '核对')}
      <Button disabled={busy} onClick={() => direct('proxy-check')}>测代理</Button>
      {account.hasTotp && <TotpButton id={id} />}
      {!screenChecks && <Button variant={dead ? 'secondary' : 'danger'} disabled={busy} onClick={() => onDead([id], !dead, id)}>{dead ? '解除死号' : '标为死号'}</Button>}
    </ActionGroup>
    <ActionGroup label="家庭支付">
      {role === 'child' && (parentId ? <>
        <Button disabled={busy || joined} onClick={() => queueFamily(operations, parentId, 'family', [account])}>邀请并加入</Button>
        <Button variant="danger" disabled={busy} onClick={() => queueFamily(operations, parentId, 'familyremove', [account])}>踢出家庭</Button>
      </> : <Button disabled={busy || joined} onClick={() => void operations.queue(id, 'familyaccept')}>接受邀请</Button>)}
      {action('payments', '关支付')}
    </ActionGroup>
    {role === 'child' && <ActionGroup label="池容器">
      <Button variant={account.poolContainerId ? 'danger' : 'secondary'} disabled={busy} onClick={changePool}>{account.poolContainerId ? '出池' : '入池'}</Button>
    </ActionGroup>}
    <ActionGroup label="账号记录">
      <Button variant="danger" disabled={busy} onClick={() => onRemove([account], isMaster ? 'masters' : 'children')}
        loading={deleting} loadingLabel={isMaster ? '正在删除…' : '正在移除…'}>{isMaster ? '删除母号' : '移除子号'}</Button>
    </ActionGroup>
  </DrawerSection>;
}

function ScreenPanel({ account, operations, onDead }: Pick<DrawerHandlers, 'operations' | 'onDead'> & { account: Account }) {
  if (account.role !== 'child' || !(account.parentId || account.poolContainerId)) return null;
  const screen = account.screen;
  const dead = isMarkedDead(account);
  const busy = operations.pending.has(account.id);
  return <DrawerSection title="人机检测">
    <div className="actions">
      <Badge tone={dead ? 'danger' : screen?.state === 'ok' ? 'success' : 'neutral'}>{dead
        ? (screen?.reason === 'manual' ? '手动死号' : '死号')
        : screen?.state === 'ok' ? '已复核' : screen?.state === 'unknown' ? '无结论' : '未检测'}</Badge>
      {screen?.checkedAt ? <span className="muted text-xs">{clock(screen.checkedAt)}</span> : null}
    </div>
    {screen?.detail && <p className="muted text-xs wrap-anywhere">{screen.detail}</p>}
    <div className="actions">
      <Button disabled={busy} onClick={() => void operations.queue(account.id, 'precheck')}>复核</Button>
      <Button variant={dead ? 'secondary' : 'danger'} disabled={busy} onClick={() => onDead([account.id], !dead, account.id)}>{dead ? '解除死号' : '标死号'}</Button>
    </div>
  </DrawerSection>;
}

function FamilyPanel({ account, index, operations }: {
  account: Account; index: AccountIndex; operations: AccountOperations;
}) {
  const [supplement, setSupplement] = useState<FamilyMember>();
  const [pulling, setPulling] = useState(false);
  const family = account.inspect?.family;
  const familyStatus = family?.state && familyLabels[family.state];
  const busy = operations.pending.has(account.id);
  const members: FamilyMember[] = family?.domVerified || family?.memberRefs?.length
    ? family.memberRefs ?? []
    : (family?.members ?? []).map(name => ({ name }));
  const invitations = family?.invitations ?? [];
  const knownChildren = index.accounts.filter(child => child.role === 'child');

  function childByEmail(email?: string) {
    if (email?.trim()) return knownChildren.find(child => sameGoogleAccount(email, child.email));
  }

  function kick(member: FamilyMember) {
    const name = member.name || member.email || '该成员';
    if (!window.confirm(`将「${name}」踢出家庭组？\n\n该成员将失去家庭共享权益。`)) return;
    void operations.queue(account.id, 'familyremove', { memberName: member.name, memberHref: member.href || '' });
  }

  return <DrawerSection title="家庭组" actions={<div className="actions">
    <Button disabled={busy} title="刷新家庭成员与待处理邀请" onClick={() => void operations.queue(account.id, 'familysync')}>同步成员</Button>
    <Button disabled={busy} onClick={() => void operations.queue(account.id, 'familysetup')}>开启家庭组与共享</Button>
    <Button disabled={busy} onClick={() => setPulling(true)}>拉子号</Button>
  </div>}>
    {family ? <div className="grid gap-2">
      <div className="actions">
        <Badge tone={familyStatus ? familyStatus.tone : 'neutral'}>{familyStatus ? familyStatus.label : '未知'}</Badge>
        {family.sharing && <Badge tone={family.sharing === 'on' ? 'success' : family.sharing === 'off' ? 'warning' : 'neutral'}>{
          family.sharing === 'on' ? '共享已开' : family.sharing === 'off' ? '共享未开' : '共享未知'
        }</Badge>}
        {family.memberCount != null && <span className="muted text-xs">成员 {family.memberCount}/5{family.full ? '（已满员）' : ''}</span>}
        {family.state === 'manager' && family.domVerified != null && <Badge tone={family.domVerified ? 'success' : 'warning'}>
          {family.domVerified ? '成员已复核' : '名单待复核'}
        </Badge>}
        {family.checkedAt ? <span className="muted text-xs">{clock(family.checkedAt)}</span> : null}
      </div>
      {family.detail && <p className="muted text-xs wrap-anywhere">{family.detail}</p>}
      {members.length > 0 && <ul aria-label="家庭成员" className="divide-y divide-line rounded-md border border-line">
        {members.map((member, index) => <li className="flex flex-wrap items-center justify-between gap-2 p-2.5" key={member.href || index}>
          <div className="grid min-w-0 gap-1">
            <span className="wrap-anywhere">{member.name || '成员'}</span>
            {member.email && <span className="muted text-xs wrap-anywhere">{member.email}</span>}
          </div>
          <div className="actions gap-1">
            {childByEmail(member.email) ? <Badge tone="success">已纳管</Badge> : <Button onClick={() => setSupplement(member)}>补充</Button>}
            <Button variant="danger" disabled={busy} onClick={() => kick(member)}>踢出</Button>
          </div>
        </li>)}
      </ul>}
      {invitations.length > 0 && <div className="grid gap-2">
        <h3 className="text-xs font-semibold">待处理邀请（{invitations.length}）</h3>
        <ul aria-label="待处理邀请" className="divide-y divide-line rounded-md border border-line">
          {invitations.map((invitation, index) => {
            const email = invitation.email?.trim();
            const name = invitation.name?.trim();
            const child = childByEmail(email);
            return <li className="flex flex-wrap items-center justify-between gap-2 p-2.5" key={invitation.id || index}>
              <div className="grid min-w-0 gap-1">
                <span className="wrap-anywhere">{name || email || '邀请'}</span>
                {name && email && name !== email && <span className="muted text-xs wrap-anywhere">{email}</span>}
              </div>
              {!child ? <Badge>未纳管</Badge> : child.parentId !== account.id
                ? <Badge tone="warning">{child.parentId ? '归属其他母号' : '待划分母号'}</Badge>
                : <Button disabled={busy || operations.pending.has(child.id) || isMarkedDead(child)}
                  onClick={() => void operations.queue(child.id, 'familyaccept', { masterId: account.id })}>接受邀请</Button>}
            </li>;
          })}
        </ul>
      </div>}
    </div> : <span className="muted">未侦察</span>}
    {!!account.familyKicks?.length && <details className="rounded-md border border-line px-3 py-2">
      <summary className="cursor-pointer text-xs font-semibold">踢出历史（{account.familyKicks.length}）</summary>
      <ul className="mt-2 grid gap-2 text-xs">{account.familyKicks.slice(0, 20).map((member, index) => <li key={index} className="flex flex-wrap justify-between gap-2">
        <span className="wrap-anywhere">{member.email || member.name || member.memberId}</span><span className="muted">{clock(member.at)}{member.method === 'protocol' ? ' · 协议' : ''}</span>
      </li>)}</ul>
    </details>}
    {supplement && <SupplementDialog masterId={account.id} member={supplement} onClose={() => setSupplement(undefined)}
      onSaved={() => operations.refresh(account.id)} />}
    {pulling && <PullChildrenDialog master={account} index={index} onClose={() => setPulling(false)}
      onChanged={() => operations.refresh(account.id)} />}
  </DrawerSection>;
}

function FamilyRoster({ account, hideDead, operations, onRemove, onDead }: DrawerHandlers & { account: Account; hideDead: boolean }) {
  const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
  const all = useRef<HTMLInputElement>(null);
  const roster = account.containerChildren ?? [];
  const children = roster.filter(child => child.parentId === account.id);
  const eligible = children.filter(child => !child.dead);
  const visible = hideDead ? eligible : children;
  const selected = eligible.filter(child => selection.has(child.id));
  const selectionChanged = selection.size !== selected.length;
  const busy = operations.pending.has(account.id);
  const href = `/accounts/children?parent=${encodeURIComponent(account.id)}`;

  useEffect(() => {
    if (all.current) all.current.indeterminate = selected.length > 0 && selected.length < eligible.length;
    if (selectionChanged) setSelection(new Set(selected.map(child => child.id)));
  }, [eligible.length, selected, selectionChanged]);

  function select(child: AccountRosterMember, checked: boolean) {
    setSelection(previous => {
      const next = new Set(previous);
      if (checked) next.add(child.id);
      else next.delete(child.id);
      return next;
    });
  }

  function submit(action: 'login' | 'shellunlock') {
    if (!selected.length) return;
    void operations.run(account.id, async () => {
      const result = await post<BatchResult>(accountPath(account.id, 'container-batch'), { action, ids: selected.map(child => child.id) });
      operations.refresh(account.id);
      operations.notify(batchFeedback(actionLabel(action), result), result.queued ? 'success' : 'warning');
    });
  }

  return <DrawerSection title="关联子号" actions={<Link to={href} className="text-link text-xs">在子号页查看</Link>}>
    {visible.length ? <>
      <div className="actions justify-between">
        <label className="actions text-xs"><input ref={all} type="checkbox" checked={eligible.length > 0 && selected.length === eligible.length} disabled={!eligible.length}
          onChange={event => setSelection(new Set(event.target.checked ? eligible.map(child => child.id) : []))} />全选关联子号</label>
        <span className="muted text-xs">已选 {selected.length} / {eligible.length}</span>
      </div>
      <ul className="max-h-64 divide-y divide-line overflow-auto rounded-md border border-line">
        {visible.map(child => <li key={child.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
          <input type="checkbox" aria-label={`选择 ${child.email}`} disabled={child.dead} checked={selection.has(child.id) && !child.dead} onChange={event => select(child, event.target.checked)} />
          <Link to={`${href}&account=${encodeURIComponent(child.id)}`} className="text-link min-w-0 wrap-anywhere">{child.email}</Link>
          <InviteBadge state={child.inviteState} />
          {child.dead && <Badge tone="danger">死号</Badge>}
          {child.shellState && shellLabels[child.shellState] && <Badge tone={shellLabels[child.shellState].tone}>{shellLabels[child.shellState].label}</Badge>}
          <Button variant="quiet" className="ml-auto min-h-7 px-2 py-0.5 text-xs" disabled={operations.pending.has(child.id)}
            onClick={() => onDead([child.id], !child.dead, child.id)}>{child.dead ? '恢复' : '标死'}</Button>
        </li>)}
      </ul>
      <div className="actions">
        <Button disabled={!selected.length || busy} onClick={() => submit('login')}>串行登录</Button>
        <Button disabled={!selected.length || busy} onClick={() => submit('shellunlock')}>串行办理 Cloud Shell</Button>
        <Button disabled={!selected.length || busy} onClick={() => queueFamily(operations, account.id, 'family', selected)}>邀请并加入</Button>
        <Button variant="danger" disabled={!selected.length || busy} onClick={() => queueFamily(operations, account.id, 'familyremove', selected)}>踢出家庭</Button>
        <Button variant="danger" disabled={!selected.length || operations.pending.has('remove')} onClick={() => onRemove(selected, 'children')}>移除子号</Button>
      </div>
      <Link to="/tasks?status=manual" className="text-link w-fit text-xs">查看待人工任务</Link>
    </> : <span className="muted text-sm">{children.length ? '关联子号已按死号偏好隐藏' : '暂无关联子号'}</span>}
    <RoxyWindows account={account} operations={operations} />
  </DrawerSection>;
}

function StateEvidence({ evidence, labels }: { evidence?: AccountEvidence; labels: Record<string, { label: string; tone: Tone }> }) {
  if (!evidence) return <span className="muted text-sm">未侦察</span>;
  const badge = evidence.state ? labels[evidence.state] : undefined;
  return <>
    <div className="actions"><Badge tone={badge?.tone}>{badge?.label || '未知'}</Badge>
      {evidence.checkedAt ? <span className="muted text-xs">{clock(evidence.checkedAt)}</span> : null}</div>
    {evidence.detail && <p className="muted text-xs wrap-anywhere">{evidence.detail}</p>}
  </>;
}

const subscriptionLabels: Record<string, { label: string; tone: Tone }> = {
  active: { label: '订阅中', tone: 'success' },
  none: { label: '无订阅', tone: 'neutral' },
  not_logged_in: { label: '登录失效', tone: 'danger' },
  error: { label: '侦察失败', tone: 'danger' }
};

function MasterInspection({ account, index, hideDead, ...handlers }: DrawerHandlers & {
  account: Account; index: AccountIndex; hideDead: boolean;
}) {
  const subscription = account.inspect?.subscription;
  return <>
    <FamilyPanel account={account} index={index} operations={handlers.operations} />
    <FamilyRoster account={account} hideDead={hideDead} {...handlers} />
    <DrawerSection title="付款资料"><StateEvidence evidence={account.inspect?.payments} labels={paymentLabels} /></DrawerSection>
    <DrawerSection title="订阅">
      <StateEvidence evidence={subscription} labels={subscriptionLabels} />
      {!!subscription?.items?.length && <ul className="divide-y divide-line rounded-md border border-line text-xs">
        {subscription.items.map((item, index) => <li key={index} className="flex flex-wrap justify-between gap-2 px-3 py-2">
          <div>{item.name}{item.note && <span className="muted"> · {item.note}</span>}</div>
          {item.renew && <span className="muted">{item.renew}</span>}
        </li>)}
      </ul>}
    </DrawerSection>
  </>;
}

function RequestReview({ probe }: { probe: AgyRequestProbe }) {
  const metadata = [
    probe.status ? `HTTP ${probe.status}` : '',
    probe.ms != null ? `${(probe.ms / 1000).toFixed(1)} 秒` : '',
    probe.checkedAt ? clock(probe.checkedAt) : ''
  ].filter(Boolean).join(' · ');
  const detail = probe.error || probe.detail;
  return <div className="grid gap-1 border-t border-line pt-2">
    <div className="actions">
      <h3 className="text-xs font-semibold">最近复核</h3>
      {probe.ok != null && <Badge tone={probe.ok ? 'success' : 'danger'}>{probe.ok ? '请求成功' : '请求失败'}</Badge>}
      {metadata && <span className="muted text-xs">{metadata}</span>}
    </div>
    {detail && <p className="muted text-xs wrap-anywhere">{detail}</p>}
  </div>;
}

function QuotaDetails({ quota }: { quota: AgyQuota }) {
  const buckets = (quota.groups ?? []).flatMap(group => group.buckets.flatMap(bucket =>
    typeof bucket.remainingPct === 'number' && Number.isFinite(bucket.remainingPct)
      ? [{ ...bucket, remainingPct: bucket.remainingPct, groupName: group.name }]
      : []
  ));
  const models = quota.models?.filter(model => model.remainingPct != null) ?? [];

  return <div className="grid gap-2 border-t border-line pt-2">
    <div className="actions">
      <h3 className="text-xs font-semibold">额度</h3>
      {quota.ok != null && <Badge tone={quota.ok ? 'success' : 'danger'}>{quota.ok ? '查询成功' : '查询失败'}</Badge>}
      {quota.checkedAt ? <span className="muted text-xs">{clock(quota.checkedAt)}</span> : null}
    </div>
    {quota.detail && <p className="muted text-xs wrap-anywhere">{quota.detail}</p>}
    {buckets.length > 0 && <ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
      {buckets.map((bucket, index) => {
        const windowName = bucket.window || bucket.id || '';
        const windowLabel = /week/i.test(windowName) ? '周' : /day|24/i.test(windowName) ? '日' : windowName;
        const label = [bucket.groupName || '额度', windowLabel].filter(Boolean).join(' · ');
        const resetAt = bucket.resetTime ? Date.parse(bucket.resetTime)
          : quota.checkedAt && bucket.resetInMs != null ? quota.checkedAt + bucket.resetInMs : undefined;
        return <li className="grid gap-1 rounded-md border border-line p-2.5 text-xs" key={`${bucket.groupName}-${bucket.id || index}`}>
          <div className="flex justify-between gap-2"><span className="min-w-0 wrap-anywhere">{label}</span><strong>{bucket.remainingPct}%</strong></div>
          <progress className="h-2 w-full accent-accent" max={100} value={bucket.remainingPct} aria-label={label} />
          {resetAt != null && Number.isFinite(resetAt) && <span className="muted">{clock(resetAt)} 重置</span>}
        </li>;
      })}
    </ul>}
    {models.length > 0 && <details className="rounded-md border border-line px-3 py-2 text-xs">
      <summary className="cursor-pointer font-semibold">模型额度（{models.length}）</summary>
      <ul className="mt-2 max-h-40 divide-y divide-line overflow-auto">
        {models.map((model, index) => <li key={`${model.modelId}-${index}`} className="flex justify-between gap-2 py-1.5">
          <span className="min-w-0 wrap-anywhere">{model.modelId}</span><strong>{model.remainingPct}%</strong>
        </li>)}
      </ul>
    </details>}
  </div>;
}

function AntigravityPanel({ account, operations }: { account: Account; operations: AccountOperations }) {
  const [token, setToken] = useState('');
  const [checks, setChecks] = useState<ReturnType<typeof checkQrFlow> | null>(null);
  const agy = account.agy;
  const hasToken = Boolean(agy?.refreshToken);
  const authStats = agy?.lastAuthStats;
  const busy = operations.pending.has(account.id);
  const jobs = useJobs('', hasToken);
  const quotaBusy = jobs.data?.jobs.some(job => job.accountId === account.id && job.action === 'agyquota'
    && (job.state === 'queued' || job.state === 'running'));
  const gcp = gcpStatus(agy);
  const cfgQ = useQuery({
    queryKey: configKey,
    queryFn: ({ signal }) => api<SettingsResponse>('/api/config', { signal }),
    staleTime: 30_000
  });
  const smsReady = Boolean(cfgQ.data?.config?.smsSend?.apiKey);
  const state = agy?.state === 'banned' ? { label: '已封禁', tone: 'danger' as const }
    : agy?.state === 'unauthorized' ? { label: '授权已失效', tone: 'danger' as const }
      : hasToken ? { label: agy?.state === 'clean' ? '已授权 · 未封禁' : '已授权', tone: 'success' as const }
        : { label: '未授权', tone: 'neutral' as const };

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const refreshToken = token.trim();
    if (refreshToken.length < 20) return;
    void operations.run(account.id, async () => {
      await post(accountPath(account.id, 'agy-token'), { refreshToken });
      setToken('');
      operations.refresh(account.id);
      operations.notify('已登记 refresh token', 'success');
    });
  }

  return <DrawerSection title="反重力 / GCP">
    <div className="actions">
      <Badge tone={state.tone}>{state.label}</Badge>
      {agy?.checkedAt ? <span className="muted text-xs">探测于 {clock(agy.checkedAt)}</span>
        : agy?.authorizedAt ? <span className="muted text-xs">授权于 {clock(agy.authorizedAt)}</span> : null}
      {authStats?.totalMs != null && <span className="muted text-xs">耗时 {(authStats.totalMs / 1000).toFixed(1)} 秒 · 请求 {(authStats.browserRequests ?? 0) + (authStats.nodeCalls ?? []).length} 次</span>}
    </div>
    <div className="actions">
      <Button disabled={busy} onClick={() => void operations.queue(account.id, 'agauth')}>授权</Button>
      <Button disabled={busy || !hasToken} onClick={() => void operations.queue(account.id, 'agprobe')}>探测</Button>
      <Button disabled={busy || !hasToken} loading={quotaBusy} loadingLabel="查询额度中…"
        onClick={() => void operations.queue(account.id, 'agyquota')}>额度</Button>
      <Button disabled={busy || !hasToken || gcp?.state === 'unlocked' || isMarkedDead(account)}
        title={!hasToken ? '授权后可解锁 GCP' : gcp?.state === 'unlocked' ? 'GCP 已解锁' : '需要验证时请人工扫码'}
        onClick={() => void operations.queue(account.id, 'gcpunlock')}>解锁 GCP</Button>
      <Button disabled={busy || !hasToken || gcp?.state === 'unlocked' || isMarkedDead(account) || !smsReady}
        title={!smsReady ? '先到设置页配置短信代发 API Key' : '验证页出码即自动提交短信代发（美区实体卡，按次计费）'}
        onClick={() => void operations.queue(account.id, 'gcpunlock', { auto: true })}>自动解锁</Button>
      <Button variant="quiet" title="用模拟数据检查扫码状态" onClick={() => setChecks(checkQrFlow())}>自动化测试</Button>
      {/* 云检测 / 办理 Cloud Shell 暂时隐藏（2026-12-15，需要时恢复 cloudcheck / shellunlock 按钮） */}
    </div>
    <p className="muted text-xs">
      {account.role === 'master' ? '母号不会进入扫码队列。' : <>「解锁 GCP」需要验证时请在<a className="text-link" href="/qrs" target="_blank" rel="noreferrer">扫码工作台</a>人工扫码。</>}
      「自动解锁」走短信代发 API（按次计费，终局失败直接判负）。自动化测试仅使用模拟数据。
    </p>
    {checks && <Dialog title="扫码状态自测" onClose={() => setChecks(null)}>
      <div className="grid gap-3 p-4">
        <strong>{checks.summary}</strong>
        <p className="muted text-sm">{checks.note}</p>
        {checks.rows.map(row => <div className="flex items-center justify-between gap-2 text-sm" key={row.name}>
          {row.name}<Badge tone={row.ok ? 'success' : 'danger'}>{row.ok ? '符合预期' : '未通过'}</Badge>
        </div>)}
      </div>
    </Dialog>}
    {agy?.detail && <p className="muted text-xs wrap-anywhere">{agy.detail}</p>}
    {gcp && <div className="grid gap-1">
      <div className="actions">
        <Badge tone={gcp.tone}>{gcp.label}</Badge>
        {gcp.checkedAt ? <span className="muted text-xs">{clock(gcp.checkedAt)}</span> : null}
      </div>
      {gcp.detail && gcp.detail !== agy?.detail && <p className="muted text-xs wrap-anywhere">{gcp.detail}</p>}
    </div>}
    <QrActions account={account} operations={operations} />
    {agy?.requestProbe && <RequestReview probe={agy.requestProbe} />}
    {agy?.quota && <QuotaDetails quota={agy.quota} />}
    <form className="flex flex-wrap items-end gap-2" onSubmit={save}>
      <label className="min-w-40 flex-1">Refresh token<input type="password" autoComplete="off" className="field" value={token}
        disabled={busy} onChange={event => setToken(event.target.value)} /></label>
      <Button type="submit" disabled={token.trim().length < 20 || busy}>登记 RT</Button>
    </form>
  </DrawerSection>;
}

function AccountInfo({ account, parent, channelNames, importerNames }: {
  account: Account; parent?: Account; channelNames: ReadonlyMap<string, string>; importerNames?: ReadonlyMap<string, string>;
}) {
  const copy = useCopy();
  const channelId = account.channelUserId || account.channelId;

  function secret(label: string, value?: string, visible?: string) {
    return <Info label={label}>{value ? <div className="actions gap-1">
      <span>{visible || '••••••••'}</span><Button variant="quiet" className="min-h-7 p-1 text-xs" onClick={() => void copy(value, label)}>复制{label}</Button>
    </div> : '—'}</Info>;
  }

  return <DrawerSection title="账号信息">
    <dl className="grid gap-2">
      {secret('邮箱', account.email, account.email)}
      {secret('密码', account.password)}
      {secret('恢复邮箱', account.recovery, account.recovery)}
      {secret('2FA 密钥', account.totp)}
      {typeof account.agy?.refreshToken === 'string' && account.agy.refreshToken && secret('RT', account.agy.refreshToken)}
      <Info label="备注">{account.label}</Info>
      {(channelId || account.role !== 'master') && <Info label="归属渠道">
        {channelId ? channelNames.get(channelId) || channelId : '未绑定'}
      </Info>}
      {importerNames && <Info label="导入人">
        {account.importedBy ? importerNames.get(account.importedBy) || account.importedBy : '系统'}
      </Info>}
      {importerNames && Boolean(account.importedAt) && <Info label="导入时间">{clock(account.importedAt)}</Info>}
      <Info label="角色">{roleLabels[account.role]}</Info>
      <Info label="所属母号">{account.parentId ? parent?.email || account.parentEmail : ''}</Info>
      {account.role !== 'master' && <Info label="池容器"><PoolAccountLink account={account} /></Info>}
      <Info label="时区">{account.timezone}</Info>
      <Info label="指纹语言">{account.locale}</Info>
    </dl>
  </DrawerSection>;
}

function AccountTechnicalInfo({ account, profileBytes }: { account: Account; profileBytes?: number }) {
  const copy = useCopy();
  const fp = account.fingerprint;
  const proxy = account.proxyInfo;
  const history = account.history ?? [];
  const pushes = Object.entries(account.push ?? {});
  const stats = account.stats;
  return <>
    <DrawerSection title="代理">
      {account.poolContainerId && <div className="actions"><Badge tone="info">池容器代理</Badge><PoolAccountLink account={account} /></div>}
      {account.proxy ? <>
        <div className="actions gap-1 text-xs"><span className="wrap-anywhere">{account.proxyMasked || '已配置'}</span>
          <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" onClick={() => { if (account.proxy) void copy(account.proxy, '代理'); }}>复制代理</Button></div>
        <div className="actions text-xs">{proxy ? <><Badge tone={proxy.ok ? 'success' : 'danger'}>{proxy.ok ? '连通' : '不通'}</Badge>
          <span className="muted wrap-anywhere">{proxyInfoLine(proxy)}</span></> : <span className="muted">未体检</span>}</div>
      </> : !account.poolContainerId && <span className="muted">直连</span>}
    </DrawerSection>
    {fp && <DrawerSection title="指纹">
      <dl className="grid gap-2">
        <Info label="平台">{fp.platform}</Info><Info label="屏幕">{fp.screen}</Info>
        <Info label="硬件">{fp.cores == null ? '' : `${fp.cores} 核 / ${fp.memory || '—'}`}</Info>
        <Info label="GPU">{fp.gpu}</Info><Info label="时区">{fp.timezone}</Info><Info label="语言">{fp.locale}</Info>
        {typeof profileBytes === 'number' && <Info label="会话空间">{new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'megabyte', maximumFractionDigits: 1 }).format(profileBytes / (1024 * 1024))}</Info>}
      </dl>
    </DrawerSection>}
    {pushes.length > 0 && <DrawerSection title="最近推送">
      <ul className="divide-y divide-line rounded-md border border-line text-xs">
        {pushes.map(([target, result]) => <li key={target} className="grid gap-1 px-3 py-2">
          <div className="actions">
            <strong>{target === 'matrixrouter' ? 'MatrixRouter' : target === 'bykey' ? 'ByKey' : target}</strong>
            <Badge tone={result.ok ? 'success' : 'danger'}>{result.ok ? '已入库' : '失败'}</Badge>
            <time className="muted">{clock(result.at)}</time>
          </div>
          {result.remoteId && <p className="muted wrap-anywhere">入库编号 {result.remoteId}</p>}
          {result.error && <p className="muted wrap-anywhere">{result.error}</p>}
          {result.note && <p className="muted wrap-anywhere">{result.note}</p>}
        </li>)}
      </ul>
    </DrawerSection>}
    <DrawerSection title="统计与历史">
      <div className="actions text-xs">
        <Badge>登录成功 {stats?.loginOk ?? 0} · 失败 {stats?.loginFail ?? 0}</Badge>
        <Badge>邀请 {stats?.familySent ?? 0}</Badge><Badge>关支付 {stats?.paymentsClosed ?? 0}</Badge>
      </div>
      {history.length ? <ul className="divide-y divide-line rounded-md border border-line text-xs">
        {history.map((entry, index) => <li key={index} className="flex flex-wrap items-start gap-2 px-3 py-2">
          <time className="muted whitespace-nowrap">{clock(entry.ts)}</time>
          <HistoryOutcome entry={entry} />
          <span className="wrap-anywhere">{actionLabel(entry.action || entry.type)}{(entry.detail || entry.msg) && ` · ${entry.detail || entry.msg}`}</span>
        </li>)}
      </ul> : <span className="muted">暂无历史</span>}
    </DrawerSection>
  </>;
}

export function AccountDrawer({ id, fallback, index, onClose, hideDead, channelNames, importerNames, ...handlers }: DrawerHandlers & {
  id: string; fallback?: Account; index: AccountIndex; onClose: () => void; hideDead: boolean;
  channelNames: ReadonlyMap<string, string>;
  importerNames?: ReadonlyMap<string, string>;
}) {
  const details = useQuery({
    queryKey: ['account', id],
    queryFn: ({ signal }) => api<{ account: Account; profileBytes?: number }>(accountPath(id), { signal }),
    gcTime: 0
  });
  const account = details.data?.account;
  const parent = account?.parentId ? index.byId.get(account.parentId) : undefined;
  const archive = account?.deleted ? { mode: 'deleted', label: '已删除账号' }
    : account?.external ? { mode: 'external', label: '外部账号' } : null;
  return <Dialog title={account?.email || fallback?.email || '账号详情'} onClose={onClose} drawer>
    {details.error && <div className="mb-3"><Notice tone="danger">{errorMessage(details.error)}</Notice></div>}
    {details.isPending ? <Loading>正在读取账号详情…</Loading> : archive ? <Notice>
      此账号已归档。<Link to={`/accounts/${archive.mode}`} className="text-link">查看{archive.label}</Link>
    </Notice> : account && <>
      <div className="actions mb-3">
        <Badge>{roleLabels[account.role]}</Badge><StatusBadge account={account} />
        <SubscriptionBadge account={account} parent={parent} /><AccountFlags account={account} />
        {isRelatedChild(account) && <InviteBadge state={account.inviteState} />}
      </div>
      {account.statusDetail && <p className="muted mb-3 text-xs wrap-anywhere">{account.statusDetail}</p>}
      <AccountActions account={account} {...handlers} />
      <ScreenPanel account={account} operations={handlers.operations} onDead={handlers.onDead} />
      {account.role === 'master' && <MasterInspection account={account} index={index} hideDead={hideDead} {...handlers} />}
      <AntigravityPanel account={account} operations={handlers.operations} />
      <AccountInfo account={account} parent={parent} channelNames={channelNames} importerNames={importerNames} />
      <AccountTechnicalInfo account={account} profileBytes={details.data?.profileBytes} />
    </>}
  </Dialog>;
}
