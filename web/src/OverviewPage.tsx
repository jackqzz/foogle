import { Activity, AlertTriangle, ArrowUpRight, CheckCircle, Container, Globe, ListTodo, Monitor, Users } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Link } from 'react-router-dom';
import { errorMessage } from './api';
import { useConnection, useOverview } from './live';
import type { Overview } from './live';
import { runningJobs } from './runtime';
import { Badge, Empty, Loading, Notice, PageHeader, Panel, RefreshButton } from './ui';
import type { Tone } from './ui';

const alertLabels: Record<string, { name: string; link: string; linkLabel: string; tone: Tone }> = {
  'manual-jobs': { name: '任务待人工处理', link: '/tasks?status=manual', linkLabel: '查看任务', tone: 'warning' },
  'waiting-qr': { name: '账号待扫码', link: '/qrs', linkLabel: '打开扫码台', tone: 'warning' },
  'reviewing-qr': { name: '扫码结果复核中', link: '/qrs', linkLabel: '打开扫码台', tone: 'info' },
  'failed-jobs': { name: '任务执行失败', link: '/tasks?status=failed', linkLabel: '查看任务', tone: 'danger' },
  'review-jobs': { name: '任务结果待核对', link: '/tasks?status=review', linkLabel: '查看任务', tone: 'warning' },
  'failed-proxies': { name: '代理体检失败', link: '/proxies?status=fail', linkLabel: '查看代理', tone: 'danger' },
  'full-pools': { name: '容器有效占用已满', link: '/pools', linkLabel: '查看容器', tone: 'warning' },
  'unproxied-pools': { name: '容器未分配代理', link: '/pools', linkLabel: '查看容器', tone: 'warning' },
  'stale-sessions': { name: '会话记录已失效', link: '/tasks?tab=logs', linkLabel: '查看日志', tone: 'warning' },
  'dead-accounts': { name: '账号已标记死号', link: '/accounts/children?health=dead&showDead=1', linkLabel: '查看子号', tone: 'warning' }
};

function Metric({ title, value, detail, icon: Icon, href }: { title: string; value: number; detail: string; icon: LucideIcon; href: string }) {
  return <Link to={href} className="panel group block p-4 hover:border-accent">
    <div className="flex items-center justify-between gap-2">
      <span className="flex items-center gap-2 text-sm font-semibold text-muted"><Icon size={17} aria-hidden="true" />{title}</span>
      <ArrowUpRight size={14} className="text-muted group-hover:text-accent" aria-hidden="true" />
    </div>
    <p className="metric-number mt-3 text-ink">{value.toLocaleString('zh-CN')}</p>
    <p className="mt-2 text-xs text-muted">{detail}</p>
  </Link>;
}

function AccountStatus({ snapshot }: { snapshot: Overview }) {
  const { accounts, statusLabels } = snapshot;
  const entries = Object.entries(accounts.byStatus).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return <Panel title="账号状态">
    <div className="grid grid-cols-3 divide-x divide-line border-b border-line">
      {([['母号', accounts.masters, '/accounts/masters'], ['子号', accounts.children, '/accounts/children'], ['独立号', accounts.standalone, '/accounts/children?role=standalone']] as const).map(([name, number, href]) =>
        <Link key={name} to={href} className="px-4 py-3 hover:bg-soft"><span className="block text-xs text-muted">{name}</span><strong className="text-lg tabular-nums text-ink">{number}</strong></Link>
      )}
    </div>
    {entries.length === 0 ? <Empty>导入账号后在这里查看状态分布</Empty> : <div className="max-h-72 space-y-3 overflow-auto p-4">
      {entries.map(([status, count]) => <div key={status} className="grid grid-cols-[minmax(84px,auto)_1fr_auto] items-center gap-3 text-xs">
        <span>{statusLabels[status] || status}</span>
        <div className="h-1.5 overflow-hidden rounded-full bg-soft" aria-hidden="true"><div className="h-full rounded-full bg-accent" style={{ width: `${100 * count / accounts.total}%` }} /></div>
        <span className="tabular-nums text-muted">{count}</span>
      </div>)}
    </div>}
  </Panel>;
}

function Alerts({ snapshot }: { snapshot: Overview }) {
  const alerts = snapshot.alerts.flatMap(alert => alertLabels[alert.code] ? [{ ...alert, ...alertLabels[alert.code] }] : []);
  return <Panel title={<span className="flex items-center gap-2"><AlertTriangle size={16} aria-hidden="true" />运维告警</span>} actions={<Badge tone={alerts.length ? 'warning' : 'success'}>{alerts.length ? `${alerts.length} 类` : '正常'}</Badge>}>
    {alerts.length === 0 ? <Empty><CheckCircle size={22} className="mx-auto mb-2" aria-hidden="true" />当前无告警</Empty> :
      <ul className="divide-y divide-line">{alerts.map(alert => <li key={alert.code} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <div className="flex items-center gap-2"><Badge tone={alert.tone}>{alert.count}</Badge><span>{alert.name}</span></div>
        <div className="actions">
          {alert.code === 'dead-accounts' && <Link className="text-link text-xs" to="/accounts/masters?health=dead&showDead=1">查看母号<span className="sr-only"> · {alert.name}</span></Link>}
          {alert.link === '/qrs'
            ? <a className="text-link text-xs" href={alert.link}>{alert.linkLabel}<span className="sr-only"> · {alert.name}</span></a>
            : <Link className="text-link text-xs" to={alert.link}>{alert.linkLabel}<span className="sr-only"> · {alert.name}</span></Link>}
        </div>
      </li>)}</ul>}
  </Panel>;
}

function ResourceStatus({ snapshot }: { snapshot: Overview }) {
  const { proxies, pools } = snapshot;
  return <Panel title="运行资源">
    <div className="grid gap-4 p-4 sm:grid-cols-2">
      <div className="min-w-0 rounded-lg border border-line bg-soft p-4">
        <Link to="/proxies" className="text-link flex items-center gap-2"><Globe size={16} aria-hidden="true" />代理池</Link>
        <dl className="mt-3 grid grid-cols-3 gap-2 text-xs text-muted">
          <div><dt>总数</dt><dd className="mt-1 text-lg font-semibold text-ink">{proxies.total}</dd></div>
          <div><dt>未绑定</dt><dd className="mt-1 text-lg font-semibold text-ink">{proxies.free}</dd></div>
          <div><dt>体检失败</dt><dd className="mt-1 text-lg font-semibold text-ink">{proxies.bad}</dd></div>
        </dl>
      </div>
      <div className="min-w-0 rounded-lg border border-line bg-soft p-4">
        <Link to="/pools" className="text-link flex items-center gap-2"><Container size={16} aria-hidden="true" />池容器</Link>
        <dl className="mt-3 grid grid-cols-3 gap-2 text-xs text-muted">
          <div><dt>容器</dt><dd className="mt-1 text-lg font-semibold text-ink">{pools.total}</dd></div>
          <div><dt>有效占用</dt><dd className="mt-1 text-lg font-semibold text-ink">{pools.occupancy} / {pools.capacity}</dd></div>
          <div><dt>总分配</dt><dd className="mt-1 text-lg font-semibold text-ink">{pools.assigned}</dd></div>
        </dl>
      </div>
    </div>
  </Panel>;
}

export function OverviewPage() {
  const overview = useOverview();
  const connection = useConnection();
  const snapshot = overview.data;
  return <>
    <PageHeader title="运维概览" description={snapshot ? `最近更新 ${new Date(snapshot.generatedAt).toLocaleTimeString('zh-CN')}` : '账号、任务与运行资源'}>
      <RefreshButton disabled={overview.isFetching} onRefresh={() => overview.refetch()}>刷新数据</RefreshButton>
    </PageHeader>
    {overview.error && <div className="mb-4"><Notice tone="danger">{errorMessage(overview.error)}{snapshot && '。下方为上次读取的数据。'}</Notice></div>}
    {snapshot && connection !== 'connected' && <div className="mb-4"><Notice tone="warning">实时连接{connection === 'connecting' ? '正在建立' : '已断开，正在重连'}。概览会定期刷新。</Notice></div>}
    {!snapshot && overview.isPending && <Panel><Loading>正在读取运行状态…</Loading></Panel>}
    {snapshot && <div className="space-y-4">
      <div className="overview-metrics">
        <Metric title="纳管账号" value={snapshot.accounts.total} detail={`${snapshot.accounts.unassigned} 个子号或独立号未划分`} icon={Users} href="/accounts/masters" />
        <Metric title="已登录账号" value={snapshot.accounts.loggedIn} detail="按账号记录的登录状态统计" icon={Activity} href="/accounts/masters?status=logged_in" />
        <Metric title="存活浏览器" value={snapshot.browser.alive} detail={`共记录 ${snapshot.browser.total} 个浏览器会话`} icon={Monitor} href="/tasks?tab=logs" />
        <Metric title="排队任务" value={snapshot.runtime.queued} detail={`占用并发 ${runningJobs(snapshot.runtime)} · 待人工 ${snapshot.runtime.manual}`} icon={ListTodo} href="/tasks" />
      </div>
      <Panel title="扫码进度" actions={<a className="text-link text-xs" href="/qrs">打开扫码工作台</a>}>
        <dl className="grid grid-cols-2 divide-x divide-line">
          <div className="px-4 py-3"><dt className="text-xs text-muted">待扫码</dt><dd className="text-lg font-semibold tabular-nums">{snapshot.runtime.waitingQr ?? 0}</dd></div>
          <div className="px-4 py-3"><dt className="text-xs text-muted">扫码复核中</dt><dd className="text-lg font-semibold tabular-nums">{snapshot.runtime.reviewingQr ?? 0}</dd></div>
        </dl>
      </Panel>
      <div className="overview-grid"><AccountStatus snapshot={snapshot} /><Alerts snapshot={snapshot} /></div>
      <ResourceStatus snapshot={snapshot} />
    </div>}
  </>;
}
