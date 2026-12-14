import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, errorMessage } from './api';
import { manualTaskView, taskPhase } from './runtime';
import type { Job, Log } from './runtime';
import { Badge, Button, Notice, useFeedback } from './ui';
import type { Tone } from './ui';

export const taskStates: Record<string, { label: string; tone: Tone }> = {
  queued: { label: '排队中', tone: 'neutral' },
  running: { label: '运行中', tone: 'info' },
  manual: { label: '待人工', tone: 'warning' },
  'qr-waiting': { label: '待扫码', tone: 'warning' },
  'qr-review': { label: '扫码复核', tone: 'info' },
  review: { label: '待核对', tone: 'warning' },
  done: { label: '完成', tone: 'success' },
  failed: { label: '失败', tone: 'danger' },
  cancelled: { label: '已取消', tone: 'neutral' }
};

const actionLabels: Record<string, string> = {
  launch: '启动', close: '关闭', login: '登录', watchlogin: '监听登录', verify: '核对',
  family: '家庭邀请', familyaccept: '接受邀请', familyremove: '踢出家庭', familysetup: '家庭组设置',
  familycancel: '取消邀请', payments: '关闭付款资料', chain: '一键链路',
  precheck: '登录复检', containerscan: '扫描登录态', probe: '状态探测', warmup: '预热访问',
  agauth: '反重力授权', agprobe: '反重力探测', cloudcheck: '云检测', shellunlock: 'Cloud Shell 验证',
  familysync: '同步成员', agyquota: '额度', gcpunlock: '解锁 GCP'
};

const logTones: Record<string, Tone> = { ok: 'success', error: 'danger', warn: 'warning', step: 'info' };
const logLabels: Record<string, string> = { error: '错误', warn: '警告', ok: '成功', info: '信息', step: '步骤', dim: '调试' };
export const activityClock = (value: number) => new Date(value).toLocaleTimeString('zh-CN', { hour12: false });
export const activityAction = (action: string) => actionLabels[action] || action;

export function jobDuration(job: Job) {
  return job.endedAt && job.startedAt && job.endedAt > job.startedAt
    ? `${((job.endedAt - job.startedAt) / 1000).toFixed(1)} 秒`
    : '';
}

export function TaskBadge({ job }: { job: Job }) {
  const phase = taskPhase(job);
  const status = taskStates[phase];
  return <Badge tone={status?.tone}>{status?.label || phase}</Badge>;
}

export function TaskAccount({ job }: { job: Job }) {
  const label = job.accountEmail || job.accountId;
  if (!job.accountRole) return <span className="text-muted">{label}</span>;
  const kind = job.accountRole === 'master' ? 'masters' : 'children';
  return <Link className="text-link wrap-anywhere" to={`/accounts/${kind}?account=${encodeURIComponent(job.accountId)}`}>{label}</Link>;
}

export function TaskBatch({ job }: { job: Job }) {
  const chain = job.params?.chain;
  if (!chain?.batch) return null;
  return <Link className="text-link wrap-anywhere" to={ '/tasks?batch=' + encodeURIComponent(chain.batch) }>
    批次 {chain.batch} · {chain.step + 1}/{chain.steps.length}
  </Link>;
}

export function ManualTask({ job }: { job: Job }) {
  const manual = manualTaskView(job);
  const client = useQueryClient();
  const notify = useFeedback();
  const mutationKey = ['job-answer', job.id];
  const busy = useIsMutating({ mutationKey }) > 0;
  const request = useMutation({
    mutationKey,
    mutationFn: (answer: 'done' | 'skip') => api(manual!.answerPath!, { method: 'POST', body: { answer } }),
    onSuccess: () => notify('已提交处理结果，等待后端核对', 'success'),
    onSettled: () => client.invalidateQueries({ queryKey: ['jobs'] })
  });
  if (!manual) return null;
  return <div className="mt-2 flex flex-wrap items-center gap-2">
    <span className="text-xs text-muted">{manual.message}</span>
    {manual.answerPath && <>
      <Button disabled={busy || request.isSuccess} onClick={() => request.mutate('done')}>{job.action === 'login' ? '已登录，复核邮箱' : '终端已可用，确认'}</Button>
      <Button variant="quiet" disabled={busy || request.isSuccess} onClick={() => request.mutate('skip')}>跳过此号</Button>
    </>}
    {request.error && <Notice tone="danger">{errorMessage(request.error)}</Notice>}
  </div>;
}

export function LogLevelFilter({ value, onChange, label = '日志级别' }: { value: string; onChange: (value: string) => void; label?: string }) {
  return <select className="field max-w-44" aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
    <option value="">全部级别</option>{Object.entries(logLabels).map(([entry, label]) => <option key={entry} value={entry}>{label}</option>)}
  </select>;
}

export function recentLogs(logs: Log[] = [], level: string, after: number) {
  return logs.filter(log => log.ts > after && (!level || log.level === level)).reverse();
}

export function LogRows({ entries, compact = false }: { entries: Log[]; compact?: boolean }) {
  return <ul className="divide-y divide-line">{entries.map((log, index) => <li key={`${log.ts}-${index}`} className={compact ? 'px-3 py-2.5 text-xs' : 'flex flex-wrap items-start gap-3 px-4 py-2.5 text-xs'}>
    <div className="flex items-center gap-2"><span className="font-mono text-muted">{activityClock(log.ts)}</span><Badge tone={logTones[log.level]}>{logLabels[log.level] || log.level}</Badge></div>
    <p className={`min-w-0 flex-1 wrap-anywhere ${compact ? 'mt-1.5 font-mono text-[11px] leading-relaxed' : ''}`}>{log.msg}</p>
  </li>)}</ul>;
}
