import { ArrowUpRight, ListTodo, PanelRightClose } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { activityAction, activityClock, jobDuration, LogLevelFilter, LogRows, ManualTask, recentLogs, TaskAccount, TaskBadge, TaskBatch } from './activity-display';
import { errorMessage } from './api';
import { useConnection, useJobs, useLogs } from './live';
import { runningJobs } from './runtime';
import type { Job, Runtime } from './runtime';
import { Button, Empty, Loading, Notice } from './ui';

export type ActivityTab = 'tasks' | 'logs';

function TaskList({ jobs }: { jobs: Job[] }) {
  return <ul className="divide-y divide-line">{jobs.map(job => {
    const detail = job.error || job.result?.detail || job.qrDetail;
    return <li key={job.id} className="px-3 py-3 text-xs">
      <div className="flex items-start justify-between gap-2"><TaskAccount job={job} /><TaskBadge job={job} /></div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-x-2 gap-y-1 text-muted">
        <span>{activityAction(job.action)}</span>
        <TaskBatch job={job} />
        <span className="font-mono text-[11px]">{jobDuration(job) || activityClock(job.createdAt)}</span>
      </div>
      {detail && <p className="mt-1.5 wrap-anywhere text-muted">{detail}</p>}
      {job.manual && <ManualTask job={job} />}
    </li>;
  })}</ul>;
}

export function ActivityPanel({ open, tab, runtime, onTab, onClose }: {
  open: boolean; tab: ActivityTab; runtime?: Runtime; onTab: (tab: ActivityTab) => void; onClose: () => void;
}) {
  const showingLogs = tab === 'logs';
  const jobs = useJobs('', open && !showingLogs);
  const logs = useLogs(open && showingLogs);
  const connection = useConnection();
  const [logLevel, setLogLevel] = useState('');
  const [clearBefore, setClearBefore] = useState(0);
  const query = showingLogs ? logs : jobs;
  const counts = runtime ?? jobs.data?.runtime;
  const visibleLogs = open && showingLogs ? recentLogs(logs.data?.logs, logLevel, clearBefore) : [];

  if (!open) return <aside id="activity-panel" className="activity-panel" hidden />;

  return <aside id="activity-panel" className="activity-panel" aria-label="任务与日志侧栏"
    onKeyDown={event => {
      if (event.key === 'Escape' && !(event.target instanceof Element && event.target.closest('select'))) onClose();
    }}>
    <header className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
      <h2 className="flex items-center gap-2 text-sm font-semibold"><ListTodo size={17} className="text-accent" aria-hidden="true" />任务与日志</h2>
      <div className="flex items-center gap-1">
        <Link to={showingLogs ? '/tasks?tab=logs' : '/tasks'} className="button button-quiet px-2" aria-label={showingLogs ? '打开完整日志页' : '打开完整任务页'} title="打开完整页面"><ArrowUpRight size={16} aria-hidden="true" /></Link>
        <Button variant="quiet" className="px-2" aria-label="收起侧栏" title="收起侧栏" onClick={onClose}><PanelRightClose size={17} aria-hidden="true" /></Button>
      </div>
    </header>
    <div className="flex items-center justify-between gap-2 border-b border-line px-3" aria-label="侧栏视图" role="group">
      <div className="flex">
        <button type="button" className="tab-link" aria-pressed={!showingLogs} onClick={() => onTab('tasks')}>任务</button>
        <button type="button" className="tab-link" aria-pressed={showingLogs} onClick={() => onTab('logs')}>日志</button>
      </div>
      <span className="flex items-center gap-1.5 text-[11px] text-muted">
        <span className={`h-1.5 w-1.5 rounded-full ${connection === 'connected' ? 'bg-[var(--ui-success)]' : 'bg-[var(--ui-warning)]'}`} aria-hidden="true" />
        {connection === 'connected' ? '实时更新' : '等待连接'}
      </span>
    </div>
    {showingLogs ? <div className="flex items-center justify-between gap-2 border-b border-line px-3 py-2">
      <LogLevelFilter value={logLevel} onChange={setLogLevel} label="侧栏日志级别" />
      <Button variant="quiet" onClick={() => setClearBefore(Date.now())} disabled={!visibleLogs.length}>清屏</Button>
    </div> : counts && <div className="flex flex-wrap justify-between gap-2 border-b border-line px-3 py-2 text-xs text-muted tabular-nums" aria-label="任务数量">
      <span>占用并发 {runningJobs(counts)}</span><span>排队 {counts.queued}</span><span>完成 {counts.done}</span><span>失败 {counts.failed}</span>
      {counts.waitingQr !== undefined && <span>待扫码 {counts.waitingQr}</span>}
      {counts.reviewingQr !== undefined && <span>扫码复核 {counts.reviewingQr}</span>}
    </div>}
    <div className="activity-scroll" key={tab}>
      {query.error && <div className="p-3"><Notice tone="danger">{errorMessage(query.error)}</Notice></div>}
      {query.isPending ? <Loading>正在读取{showingLogs ? '日志' : '任务'}…</Loading> : showingLogs ? (
        visibleLogs.length ? <LogRows entries={visibleLogs} compact /> : <Empty>暂无符合条件的日志</Empty>
      ) : jobs.data?.jobs.length ? <TaskList jobs={jobs.data.jobs} /> : <Empty>暂无任务</Empty>}
    </div>
  </aside>;
}
