import { Activity } from 'lucide-react';
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { activityAction, activityClock, jobDuration, LogLevelFilter, LogRows, ManualTask, recentLogs, TaskAccount, TaskBadge, TaskBatch, taskStates } from './activity-display';
import { errorMessage } from './api';
import { useConnection, useJobs, useLogs } from './live';
import { taskPhase } from './runtime';
import type { Job } from './runtime';
import { Button, Empty, Loading, Notice, PageHeader, Panel, RefreshButton } from './ui';

function TaskTable({ jobs }: { jobs: Job[] }) {
  if (!jobs.length) return <Empty>暂无符合条件的任务</Empty>;
  return <div className="table-scroll"><table className="data-table min-w-[650px]">
    <thead><tr><th scope="col">账号与动作</th><th scope="col">状态</th><th scope="col">结果</th><th scope="col">创建时间</th></tr></thead>
    <tbody>{jobs.map(job => {
      const duration = jobDuration(job);
      return <tr key={job.id}>
        <td>
          <div className="text-xs"><TaskAccount job={job} /></div>
          <span className="mt-0.5 inline-block font-semibold">{activityAction(job.action)}</span>
          {job.params?.chain?.batch && <div className="text-xs"><TaskBatch job={job} /></div>}
        </td>
        <td className="align-top"><TaskBadge job={job} /></td>
        <td className="max-w-[480px] wrap-anywhere text-xs text-muted">
          {job.error || job.result?.detail || job.qrDetail || (!job.manual && '—')}
          {job.manual && <ManualTask job={job} />}
        </td>
        <td className="whitespace-nowrap text-xs tabular-nums text-muted">{activityClock(job.createdAt)}{duration && <span className="block">{duration}</span>}</td>
      </tr>;
    })}</tbody>
  </table></div>;
}

export function TasksPage() {
  const [params, setParams] = useSearchParams();
  const showingLogs = params.get('tab') === 'logs';
  const filter = params.get('status') || '';
  const batch = params.get('batch') || '';
  const step = params.get('step') || '';
  const jobs = useJobs(filter, !showingLogs, { batch, step });
  const logs = useLogs(showingLogs);
  const query = showingLogs ? logs : jobs;
  const [logLevel, setLogLevel] = useState('');
  const [clearBefore, setClearBefore] = useState(0);
  const connection = useConnection();
  const visibleJobs = (jobs.data?.jobs || []).filter(job => !filter || taskPhase(job) === filter);
  const visibleLogs = recentLogs(logs.data?.logs, logLevel, clearBefore);

  function filterBy(key: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    if (key === 'batch') next.delete('step');
    setParams(next);
  }

  return <>
    <PageHeader title="任务与日志" description={showingLogs ? '查看当前服务的最近 400 条日志' : '查看队列进度、人工处理和任务结果'}>
      <RefreshButton key={showingLogs ? 'logs' : 'tasks'} disabled={query.isFetching} onRefresh={() => query.refetch()} />
    </PageHeader>
    <Panel>
      <div className="flex items-center justify-between gap-2 border-b border-line px-3">
        <nav aria-label="任务视图" className="flex"><Link className="tab-link" aria-current={!showingLogs ? 'page' : undefined} to="/tasks">任务</Link><Link className="tab-link" aria-current={showingLogs ? 'page' : undefined} to="/tasks?tab=logs">日志</Link></nav>
        <span className="flex items-center gap-1 text-xs text-muted"><Activity size={14} aria-hidden="true" />{connection === 'connected' ? '实时更新' : '等待实时连接'}</span>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2.5">
        {showingLogs ? <><LogLevelFilter value={logLevel} onChange={setLogLevel} /><Button variant="quiet" onClick={() => setClearBefore(Date.now())}>清屏</Button></> : <>
          <div className="actions">
            <select className="field max-w-44" aria-label="任务状态" value={filter} onChange={event => filterBy('status', event.target.value)}>
              <option value="">全部状态</option>{Object.entries(taskStates).map(([value, status]) => <option key={value} value={value}>{status.label}</option>)}
            </select>
            {batch && <>
              <Button variant="quiet" onClick={() => filterBy('batch', '')}>批次 {batch} ×</Button>
              {!!jobs.data?.batch?.steps.length && <select className="field max-w-44" aria-label="批次阶段" value={step} onChange={event => filterBy('step', event.target.value)}>
                <option value="">全部阶段</option>
                {jobs.data.batch.steps.map((action, index) => <option key={index} value={index}>{index + 1} · {activityAction(action)}</option>)}
              </select>}
            </>}
          </div>
          <span className="text-xs text-muted">{visibleJobs.length} 条任务</span>
        </>}
      </div>
      {query.error && <div className="p-3"><Notice tone="danger">{errorMessage(query.error)}</Notice></div>}
      {query.isPending ? <Loading>正在读取{showingLogs ? '日志' : '任务'}…</Loading> : showingLogs ? (
        visibleLogs.length ? <LogRows entries={visibleLogs} /> : <Empty>暂无符合条件的日志</Empty>
      ) : <TaskTable jobs={visibleJobs} />}
    </Panel>
  </>;
}
