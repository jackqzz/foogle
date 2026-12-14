import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { Badge, Button, useFeedback } from '../ui';
import type { Tone } from '../ui';
import { accountPath, actionLabel, post } from './account-requests';
import type { AccountOperations } from './account-requests';
import { hasNoSubscription, isMarkedDead, statusLabels } from './model';
import type { Account, AccountEvidence, AccountHistory, AccountProxyInfo, AccountRole, Subscription } from './model';

export const roleLabels: Record<AccountRole, string> = { master: '母号', child: '子号', standalone: '独立号' };

export const inviteLabels: Record<string, { label: string; tone: Tone }> = {
  joined: { label: '已加入', tone: 'success' },
  sent: { label: '已发送', tone: 'info' },
  pending: { label: '待处理', tone: 'neutral' },
  rejected: { label: '被拒绝', tone: 'danger' },
  conflict: { label: '冲突', tone: 'danger' },
  failed: { label: '失败', tone: 'danger' }
};

export const familyLabels: Record<string, { label: string; tone: Tone }> = {
  manager: { label: '管理员', tone: 'success' },
  no_family: { label: '无家庭组', tone: 'warning' },
  member_of_other: { label: '他人家庭成员', tone: 'warning' },
  not_logged_in: { label: '登录失效', tone: 'danger' },
  error: { label: '侦察失败', tone: 'danger' }
};

export const paymentLabels: Record<string, { label: string; tone: Tone }> = {
  open: { label: '付款开启', tone: 'warning' },
  closed_or_none: { label: '已关闭／未开通', tone: 'success' },
  not_logged_in: { label: '登录失效', tone: 'danger' },
  error: { label: '侦察失败', tone: 'danger' }
};

const unlockLabels: Record<string, { label: string; tone: Tone }> = {
  unlocked: { label: '已解锁', tone: 'success' },
  eligible: { label: '未解锁', tone: 'warning' },
  ineligible: { label: '不可解锁', tone: 'danger' },
  unknown: { label: '解锁未知', tone: 'neutral' }
};

export const shellLabels: Record<string, { label: string; tone: Tone }> = {
  clean: { label: '云服务正常', tone: 'success' },
  verify: { label: '云待验证', tone: 'warning' },
  bound_phone: { label: '原号验证', tone: 'warning' },
  disabled: { label: '云服务已禁', tone: 'danger' },
  manual_qr: { label: '待扫码', tone: 'warning' },
  manual_checking: { label: '系统复核中', tone: 'info' },
  unlocking: { label: '解锁中', tone: 'info' },
  manual_confirmed: { label: '扫码待复核', tone: 'info' },
  qr_unverified: { label: '解锁未核实', tone: 'warning' },
  qr_failed: { label: '扫码终止', tone: 'danger' },
  probe_failed: { label: '复核失败', tone: 'danger' },
  sms_failed: { label: '短信验证失败', tone: 'danger' },
  unknown: { label: '云服务未知', tone: 'neutral' }
};

function gcpBadge(state: string, evidence?: AccountEvidence | null) {
  return {
    state, ...(unlockLabels[state] ?? shellLabels[state] ?? unlockLabels.unknown),
    detail: evidence?.detail, checkedAt: evidence?.checkedAt
  };
}

export function gcpStatus(agy: Account['agy']) {
  if (!agy) return;
  const { unlock, shell, requestProbe } = agy;
  if (agy.state === 'banned') return gcpBadge('ineligible', agy);
  if (shell?.state === 'disabled') return gcpBadge('disabled', shell);
  if (requestProbe?.ok === true) return gcpBadge('unlocked', unlock?.state === 'unlocked' ? unlock : requestProbe);
  if (agy.unlockedForFamily) return gcpBadge('unlocked', unlock?.state === 'unlocked' ? unlock : shell);

  const requestNeedsVerification = /verify your account|validation_required|further action is required|verify=/i.test(
    `${requestProbe?.error || ''} ${requestProbe?.detail || ''}`
  );
  if (unlock?.state === 'unlocked' && !requestNeedsVerification) return gcpBadge('unlocked', unlock);
  if (unlock?.state === 'ineligible') return gcpBadge('ineligible', unlock);

  const needsVerification = requestNeedsVerification || unlock?.state === 'eligible';
  const shellState = shell?.state;
  if (shellState && shellState !== 'unknown' && Object.hasOwn(shellLabels, shellState) && (shellState !== 'clean' || !needsVerification)) {
    return gcpBadge(shellState, shell);
  }
  if (needsVerification) return gcpBadge('eligible', requestNeedsVerification ? requestProbe : unlock);
  if (unlock || shell || requestProbe) return gcpBadge('unknown', unlock ?? shell ?? requestProbe);
}

const statusTones: Record<string, Tone> = {
  logged_in: 'success', running: 'info', launching: 'info',
  session_unconfirmed: 'warning', otp_required: 'warning', sms_required: 'warning',
  needs_verification: 'warning', qr_challenge: 'warning', captcha: 'warning',
  no_account: 'danger', bad_password: 'danger', blocked: 'danger',
  suspended: 'danger', dead: 'danger', error: 'danger'
};

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
});

export function clock(value?: number) {
  const timestamp = new Date(value ?? 0);
  return value && Number.isFinite(timestamp.getTime()) ? dateFormatter.format(timestamp) : '—';
}

export function StatusBadge({ account }: { account: Account }) {
  const status = account.status || 'unknown';
  const label = account.statusLabel || statusLabels[status as keyof typeof statusLabels] || status;
  return <span title={account.statusDetail}><Badge tone={statusTones[status]}>{label}</Badge></span>;
}

export function InviteBadge({ state }: { state?: string }) {
  if (!state || state === 'none' || state === 'unknown') return null;
  const badge = inviteLabels[state];
  return <Badge tone={badge?.tone}>{badge?.label || state}</Badge>;
}

function subscriptionSummary(subscription?: Subscription): { label: string; tone: Tone; detail?: string } {
  if (!subscription) return { label: '订阅未检', tone: 'neutral' };
  if (hasNoSubscription(subscription)) return { label: '无订阅', tone: 'danger', detail: subscription.detail };
  if (subscription.state !== 'active') return { label: '订阅未知', tone: 'neutral', detail: subscription.detail };
  const names = subscription.items?.map(({ name }) => name) ?? [];
  const label = names.some(name => /ai\s*ultra/i.test(name)) ? 'AI Ultra'
    : names.some(name => /ai\s*(pro|premium)/i.test(name)) ? 'AI Pro'
      : names[0] || '已订阅';
  return { label, tone: 'success', detail: (subscription.items ?? []).map(item => [item.name, item.renew || item.note].filter(Boolean).join(' · ')).join(' ｜ ') || subscription.detail };
}

export function SubscriptionBadge({ account, parent }: { account: Account; parent?: Account }) {
  let info = subscriptionSummary(account.inspect?.subscription);
  if (account.role === 'child' && !account.inspect?.subscription && parent) {
    const inherited = subscriptionSummary(parent.inspect?.subscription);
    if (inherited.tone === 'success') {
      if (account.inviteState !== 'joined') info = { ...inherited, label: `待享 · ${inherited.label}`, tone: 'neutral' };
      else if (parent.inspect?.family?.sharing === 'off') info = { ...inherited, label: `待开共享 · ${inherited.label}`, tone: 'warning' };
      else info = { ...inherited, label: `共享 · ${inherited.label}` };
    } else {
      info = inherited.tone === 'danger' ? inherited : { ...inherited, label: '母号订阅未检' };
    }
  }
  return <span className="min-w-0" title={info.detail}><Badge tone={info.tone}>{info.label}</Badge></span>;
}

export function AccountFlags({ account }: { account: Account }) {
  const agy = account.agy;
  const gcp = gcpStatus(agy);
  return <>
    {account.live && <Badge tone="success">运行中</Badge>}
    {isMarkedDead(account) && account.status !== 'dead' && <Badge tone="danger">死号</Badge>}
    {account.hasPassword === false && <Badge tone="warning">缺密码</Badge>}
    {agy?.state === 'banned' ? <Badge tone="danger">反重力封</Badge>
      : agy?.state === 'unauthorized' ? <Badge tone="danger">掉授权</Badge>
      : (agy?.state === 'clean' || agy?.refreshToken) && <Badge tone="success">已授权</Badge>}
    {gcp && gcp.state !== 'eligible' && gcp.state !== 'unknown' && <span title={gcp.detail}><Badge tone={gcp.tone}>{gcp.label}</Badge></span>}
  </>;
}

export function proxyInfoLine(info?: AccountProxyInfo | null) {
  if (!info) return '';
  if (!info.ok) return info.error || '不通';
  return [info.exitIp || '连通', info.country, info.ms == null ? '' : `${info.ms}ms`].filter(Boolean).join(' · ');
}

const reviewOutcomes = new Set(['session_unconfirmed', 'manual_qr', 'manual_checking', 'unlocking', 'manual_confirmed', 'qr_unverified']);

export function HistoryOutcome({ entry }: { entry?: AccountHistory }) {
  if (entry?.state && reviewOutcomes.has(entry.state)) return <Badge tone="warning">待核对</Badge>;
  if (entry?.ok === false) return <Badge tone="danger">失败</Badge>;
  return null;
}

export function LatestActivity({ account }: { account: Account }) {
  const latest = account.history?.[0];
  const succeeded = account.stats?.loginOk ?? 0;
  const failed = account.stats?.loginFail ?? 0;
  return <div className="grid gap-1 text-xs">
    <span className="actions">{actionLabel(latest?.action || latest?.type)}
      <HistoryOutcome entry={latest} />
    </span>
    <span className="muted whitespace-nowrap">{clock(latest?.ts)} · 登录 {succeeded}/{succeeded + failed}</span>
  </div>;
}

function copyWithSelection(text: string) {
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const area = document.createElement('textarea');
  area.value = text;
  area.readOnly = true;
  area.className = 'sr-only';
  (previous?.closest('dialog[open]') ?? document.body).append(area);
  try {
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    area.remove();
    previous?.focus({ preventScroll: true });
  }
}

export function useCopy() {
  const notify = useFeedback();
  return async function copy(text: string, label: string) {
    let copied = false;
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      // A browser can deny modern clipboard access while permitting a selected-text copy.
    }
    if (!copied) copied = copyWithSelection(text);
    notify(copied ? `已复制${label}` : `复制${label}失败`, copied ? 'success' : 'warning');
    return copied;
  };
}

export function TotpButton({ id }: { id: string }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const request = useRef<AbortController | null>(null);
  const notify = useFeedback();
  const copy = useCopy();

  useEffect(() => () => {
    clearTimeout(timer.current);
    request.current?.abort();
  }, [id]);

  async function generate() {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    try {
      const response = await api<{ code: string; remaining: number }>(accountPath(id, 'totp'), { signal: controller.signal });
      setCode(response.code);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCode(''), Math.max(1, Math.min(response.remaining || 30, 30)) * 1000);
      await copy(response.code, '2FA 验证码');
    } catch (error) {
      if (!controller.signal.aborted) notify(`获取验证码失败 · ${errorMessage(error)}`, 'danger');
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" onClick={() => void generate()} disabled={busy} title="生成当前 2FA 验证码并复制">{code || '2FA'}</Button>;
}

export function QrActions({ account, operations }: { account: Account; operations: AccountOperations }) {
  const state = gcpStatus(account.agy)?.state;
  const href = `/qr/${encodeURIComponent(account.id)}`;
  if (state === 'manual_checking' || state === 'unlocking' || state === 'manual_confirmed') {
    return <a className="text-link text-xs" href={href} target="_blank" rel="noreferrer">查看扫码进度</a>;
  }
  if (state !== 'manual_qr') return null;
  if (!account.hasQr) return <span className="muted text-xs">待截图</span>;
  const busy = operations.pending.has(account.id);
  const canSubmit = Boolean(account.agy?.refreshToken);

  function resolve(action: 'done' | 'fail') {
    if (action === 'fail' && !window.confirm('终止此账号的扫码验证？')) return;
    void operations.run(account.id, async () => {
      try {
        await post(accountPath(account.id, 'qr-resolve'), { action });
        operations.notify(action === 'done' ? '已提交扫码结果，系统复核中' : '已终止扫码验证', action === 'done' ? 'info' : 'success');
      } finally {
        operations.refresh(account.id);
      }
    });
  }

  return <div className="actions">
    <a className="text-link text-xs" href={href} target="_blank" rel="noreferrer">查看二维码</a>
    <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" disabled={busy || !canSubmit}
      title={canSubmit ? '提交扫码结果，等待系统复核' : '授权后可提交扫码复核'} onClick={() => resolve('done')}>已扫完</Button>
    <Button variant="quiet" className="min-h-7 px-1.5 py-0 text-xs" disabled={busy} onClick={() => resolve('fail')}>终止</Button>
  </div>;
}

export function PoolAccountLink({ account }: { account: Account }) {
  return account.poolContainerId ? <Link className="text-link text-xs" to={`/pools?pool=${encodeURIComponent(account.poolContainerId)}`}>
    {account.poolContainerName || account.poolContainerId}
  </Link> : <span className="muted text-xs">未入池</span>;
}
