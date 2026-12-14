import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent, PropsWithChildren, ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { sameGoogleAccount } from '../../../src/util/gmail.js';
import { ApiError, api, errorMessage } from '../api';
import { Badge, Button, Dialog, Loading, Notice, Panel } from '../ui';
import type { Tone } from '../ui';
import {
  AccountFlags, InviteBadge, PoolAccountLink, QrActions, StatusBadge, SubscriptionBadge, TotpButton,
  clock, familyLabels, paymentLabels, proxyInfoLine, roleLabels, shellLabels, unlockLabels, useCopy
} from './account-display';
import { accountPath, actionLabel, batchFeedback, post } from './account-requests';
import type { AccountOperations, BatchResult } from './account-requests';
import { SupplementDialog } from './AccountDialogs';
import { isMarkedDead, isRelatedChild } from './model';
import type { Account, AccountEvidence, AccountIndex, AccountKind, AccountProxyInfo, AccountRosterMember, FamilyMember, RemovalTarget } from './model';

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
      <Button variant="danger" disabled={deleting || busy} onClick={() => onRemove([account], isMaster ? 'masters' : 'children')}>{isMaster ? '删除母号' : '移除子号'}</Button>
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

function FamilyPanel({ account, index, operations, onImport }: {
  account: Account; index: AccountIndex; operations: AccountOperations; onImport: () => void;
}) {
  const [supplement, setSupplement] = useState<FamilyMember>();
  const family = account.inspect?.family;
  const familyStatus = family?.state && familyLabels[family.state];
  const busy = operations.pending.has(account.id);
  const refs = [...(family?.memberRefs ?? [])];
  const members: FamilyMember[] = (family?.members ?? []).map(name => {
    const match = refs.findIndex(ref => ref.name === name);
    return match >= 0 ? refs.splice(match, 1)[0] : { name };
  });
  members.push(...refs);
  const knownChildren = index.accounts.filter(child => child.role === 'child');

  function kick(member: FamilyMember) {
    if (!window.confirm(`将「${member.name}」踢出家庭组？\n\n该成员将失去家庭共享权益。`)) return;
    void operations.queue(account.id, 'familyremove', { memberName: member.name, memberHref: member.href || '' });
  }

  return <DrawerSection title="家庭组" actions={<div className="actions">
    <Button disabled={busy} onClick={() => void operations.queue(account.id, 'familysetup')}>开启家庭组与共享</Button>
    <Button onClick={onImport}>导入子号</Button>
  </div>}>
    {family ? <div className="grid gap-2">
      <div className="actions">
        <Badge tone={familyStatus ? familyStatus.tone : 'neutral'}>{familyStatus ? familyStatus.label : '未知'}</Badge>
        {family.sharing && <Badge tone={family.sharing === 'on' ? 'success' : family.sharing === 'off' ? 'warning' : 'neutral'}>{
          family.sharing === 'on' ? '共享已开' : family.sharing === 'off' ? '共享未开' : '共享未知'
        }</Badge>}
        {family.memberCount != null && <span className="muted text-xs">成员 {family.memberCount}/5{family.full ? '（已满员）' : ''}</span>}
        {family.checkedAt ? <span className="muted text-xs">{clock(family.checkedAt)}</span> : null}
      </div>
      {family.detail && <p className="muted text-xs wrap-anywhere">{family.detail}</p>}
      {members.length > 0 && <ul className="divide-y divide-line rounded-md border border-line">
        {members.map((member, index) => {
          const managed = member.email && knownChildren.some(child => sameGoogleAccount(member.email || '', child.email));
          return <li className="flex flex-wrap items-center justify-between gap-2 p-2.5" key={member.href || index}>
            <div className="grid min-w-0 gap-1"><span className="wrap-anywhere">{member.name}</span>{member.email && <span className="muted text-xs wrap-anywhere">{member.email}</span>}</div>
            <div className="actions gap-1">
              {managed ? <Badge tone="success">已纳管</Badge> : <Button onClick={() => setSupplement(member)}>补充</Button>}
              <Button variant="danger" disabled={busy} onClick={() => kick(member)}>踢出</Button>
            </div>
          </li>;
        })}
      </ul>}
    </div> : <span className="muted">未侦察</span>}
    {!!account.familyKicks?.length && <details className="rounded-md border border-line px-3 py-2">
      <summary className="cursor-pointer text-xs font-semibold">踢出历史（{account.familyKicks.length}）</summary>
      <ul className="mt-2 grid gap-2 text-xs">{account.familyKicks.slice(0, 20).map((member, index) => <li key={index} className="flex flex-wrap justify-between gap-2">
        <span className="wrap-anywhere">{member.email || member.name || member.memberId}</span><span className="muted">{clock(member.at)}{member.method === 'protocol' ? ' · 协议' : ''}</span>
      </li>)}</ul>
    </details>}
    {supplement && <SupplementDialog masterId={account.id} member={supplement} onClose={() => setSupplement(undefined)}
      onSaved={() => operations.refresh(account.id)} />}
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
    <div className="actions justify-between border-t border-line pt-2 text-xs">
      {account.childrenProfileId && <span className="muted">{account.childrenProfileName || '已记录 Roxy 窗口'}</span>}
      <a href="/" className="text-link" target="_blank" rel="noreferrer">在旧版管理 Roxy 窗口</a>
    </div>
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

function MasterInspection({ account, index, onImport, hideDead, ...handlers }: DrawerHandlers & {
  account: Account; index: AccountIndex; onImport: () => void; hideDead: boolean;
}) {
  const subscription = account.inspect?.subscription;
  return <>
    <FamilyPanel account={account} index={index} operations={handlers.operations} onImport={onImport} />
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

function AntigravityPanel({ account, operations }: { account: Account; operations: AccountOperations }) {
  const [token, setToken] = useState('');
  const agy = account.agy;
  const hasToken = Boolean(agy?.refreshToken);
  const authStats = agy?.lastAuthStats;
  const busy = operations.pending.has(account.id);
  const state = agy?.state === 'banned' ? { label: '已封禁', tone: 'danger' as const }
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

  return <DrawerSection title="反重力">
    <div className="actions">
      <Badge tone={state.tone}>{state.label}</Badge>
      {agy?.checkedAt ? <span className="muted text-xs">探测于 {clock(agy.checkedAt)}</span>
        : agy?.authorizedAt ? <span className="muted text-xs">授权于 {clock(agy.authorizedAt)}</span> : null}
      {authStats?.totalMs != null && <span className="muted text-xs">耗时 {(authStats.totalMs / 1000).toFixed(1)} 秒 · 请求 {(authStats.browserRequests ?? 0) + (authStats.nodeCalls ?? []).length} 次</span>}
    </div>
    <div className="actions">
      <Button disabled={busy} onClick={() => void operations.queue(account.id, 'agauth')}>授权</Button>
      <Button disabled={busy || !hasToken} onClick={() => void operations.queue(account.id, 'agprobe')}>探测</Button>
      <Button disabled={busy} onClick={() => void operations.queue(account.id, 'cloudcheck')}>云检测</Button>
      <Button disabled={busy} onClick={() => void operations.queue(account.id, 'shellunlock')}>办理 Cloud Shell</Button>
    </div>
    {agy?.detail && <p className="muted text-xs wrap-anywhere">{agy.detail}</p>}
    {agy?.unlock && <StateEvidence evidence={agy.unlock} labels={unlockLabels} />}
    {agy?.shell && <StateEvidence evidence={agy.shell} labels={shellLabels} />}
    <QrActions account={account} operations={operations} />
    <form className="flex flex-wrap items-end gap-2" onSubmit={save}>
      <label className="min-w-40 flex-1">Refresh token<input type="password" autoComplete="off" className="field" value={token}
        disabled={busy} onChange={event => setToken(event.target.value)} /></label>
      <Button type="submit" disabled={token.trim().length < 20 || busy}>登记 RT</Button>
    </form>
  </DrawerSection>;
}

function AccountInfo({ account, parent }: { account: Account; parent?: Account }) {
  const copy = useCopy();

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
    <DrawerSection title="统计与历史">
      <div className="actions text-xs">
        <Badge>登录成功 {stats?.loginOk ?? 0} · 失败 {stats?.loginFail ?? 0}</Badge>
        <Badge>邀请 {stats?.familySent ?? 0}</Badge><Badge>关支付 {stats?.paymentsClosed ?? 0}</Badge>
      </div>
      {history.length ? <ul className="divide-y divide-line rounded-md border border-line text-xs">
        {history.map((entry, index) => <li key={index} className="flex flex-wrap items-start gap-2 px-3 py-2">
          <time className="muted whitespace-nowrap">{clock(entry.ts)}</time>
          {entry.state === 'session_unconfirmed' ? <Badge tone="warning">待核对</Badge> : entry.ok === false && <Badge tone="danger">失败</Badge>}
          <span className="wrap-anywhere">{actionLabel(entry.action || entry.type)}{(entry.detail || entry.msg) && ` · ${entry.detail || entry.msg}`}</span>
        </li>)}
      </ul> : <span className="muted">暂无历史</span>}
    </DrawerSection>
  </>;
}

export function AccountDrawer({ id, fallback, index, onClose, onImport, hideDead, ...handlers }: DrawerHandlers & {
  id: string; fallback?: Account; index: AccountIndex; onClose: () => void; onImport: (account: Account) => void; hideDead: boolean;
}) {
  const details = useQuery({
    queryKey: ['account', id],
    queryFn: ({ signal }) => api<{ account: Account; profileBytes?: number }>(accountPath(id), { signal }),
    gcTime: 0
  });
  const account = details.data?.account;
  const parent = account?.parentId ? index.byId.get(account.parentId) : undefined;
  return <Dialog title={account?.email || fallback?.email || '账号详情'} onClose={onClose} drawer>
    {details.error && <div className="mb-3"><Notice tone="danger">{errorMessage(details.error)}</Notice></div>}
    {details.isPending ? <Loading>正在读取账号详情…</Loading> : account && <>
      <div className="actions mb-3">
        <Badge>{roleLabels[account.role]}</Badge><StatusBadge account={account} />
        <SubscriptionBadge account={account} parent={parent} /><AccountFlags account={account} />
        {isRelatedChild(account) && <InviteBadge state={account.inviteState} />}
      </div>
      {account.statusDetail && <p className="muted mb-3 text-xs wrap-anywhere">{account.statusDetail}</p>}
      <AccountActions account={account} {...handlers} />
      <ScreenPanel account={account} operations={handlers.operations} onDead={handlers.onDead} />
      {account.role === 'master' && <MasterInspection account={account} index={index} hideDead={hideDead} onImport={() => onImport(account)} {...handlers} />}
      <AntigravityPanel account={account} operations={handlers.operations} />
      <AccountInfo account={account} parent={parent} />
      <AccountTechnicalInfo account={account} profileBytes={details.data?.profileBytes} />
    </>}
  </Dialog>;
}
