import { QueryClient, QueryClientProvider, useMutation, useQueryClient } from '@tanstack/react-query';
import { Activity, AppWindow, Archive, Boxes, ExternalLink, Globe, ListTodo, LogOut, Moon, Network, PanelRight, ScanLine, Settings, Shield, Square, Sun, Trash2, UserRound, Users, Workflow } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, NavLink, Outlet, Route, Routes } from 'react-router-dom';
import { ApiError, api, errorMessage } from './api';
import { ActivityPanel } from './ActivityPanel';
import type { ActivityTab } from './ActivityPanel';
import { LiveProvider, useConnection, useOverview } from './live';
import { OverviewPage } from './OverviewPage';
import { TasksPage } from './TasksPage';
import { AccountArchivePage } from './accounts/AccountArchivePage';
import { AccountsPage } from './accounts/AccountsPage';
import { AutomationPage } from './resources/AutomationPage';
import { PoolsPage } from './resources/PoolsPage';
import { ProxiesPage } from './resources/ProxiesPage';
import { SettingsPage } from './resources/SettingsPage';
import { runningJobs } from './runtime';
import { ChannelsPage } from './system/ChannelsPage';
import { UsersPage } from './system/UsersPage';
import { useSession } from './system/session';
import type { SessionCaps } from './system/session';
import { Badge, Button, Dialog, FeedbackProvider, Notice, PageHeader, useFeedback } from './ui';
import './styles.css';

type NavItem = { to: string; label: string; icon: LucideIcon; capability?: keyof SessionCaps };

const navigation: { label: string; links: NavItem[] }[] = [
  { label: '运行', links: [{ to: '/overview', label: '运维概览', icon: Activity }, { to: '/tasks', label: '任务与日志', icon: ListTodo }] },
  { label: '账号与资源', links: [
    { to: '/accounts/masters', label: '母号', icon: UserRound },
    { to: '/accounts/children', label: '子号', icon: Users },
    { to: '/accounts/external', label: '外部账号', icon: Archive },
    { to: '/accounts/deleted', label: '已删除账号', icon: Trash2 },
    { to: '/pools', label: '池容器', icon: Boxes },
    { to: '/proxies', label: '代理池', icon: Globe }
  ] },
  { label: '系统', links: [
    { to: '/automation', label: '自动化', icon: Workflow },
    { to: '/users', label: '系统账号', icon: Shield, capability: 'usersRead' },
    { to: '/channels', label: '渠道', icon: Network, capability: 'console' },
    { to: '/settings', label: '设置', icon: Settings }
  ] }
];
const isDemo = document.documentElement.dataset.foogleDemo === 'true';

function readTheme() {
  try { return localStorage.getItem('foogle-theme') === 'dark' ? 'dark' : 'light'; }
  catch { return 'light'; }
}

function readActivityPreference(): { open: boolean; tab: ActivityTab } {
  try {
    const value = localStorage.getItem('foogle-activity-panel');
    return { open: value === 'tasks' || value === 'logs', tab: value === 'logs' || value === 'closed-logs' ? 'logs' : 'tasks' };
  } catch {
    return { open: false, tab: 'tasks' };
  }
}

function Layout() {
  const [theme, setTheme] = useState<'light' | 'dark'>(readTheme);
  const [confirmStop, setConfirmStop] = useState(false);
  const [activity, setActivity] = useState(readActivityPreference);
  const snapshot = useOverview();
  const connection = useConnection();
  const client = useQueryClient();
  const notify = useFeedback();
  const session = useSession();
  const logout = useMutation({
    mutationFn: () => api('/api/auth/logout', { method: 'POST' }),
    onSuccess: () => location.assign('/login'),
    onError: error => notify(errorMessage(error), 'danger')
  });
  const stop = useMutation({
    mutationFn: () => api<{ closed: number }>('/api/stop-all', { method: 'POST', body: {} }),
    onSuccess: async result => {
      setConfirmStop(false);
      notify(`已关闭 ${result.closed} 个实例`, 'success');
      await Promise.all(['overview', 'accounts', 'account', 'jobs'].map(key => client.invalidateQueries({ queryKey: [key] })));
    }
  });
  useEffect(() => { document.documentElement.dataset.consoleTheme = theme; }, [theme]);
  useEffect(() => {
    try { localStorage.setItem('foogle-activity-panel', activity.open ? activity.tab : `closed-${activity.tab}`); }
    catch { /* Preferences remain active for this tab. */ }
  }, [activity]);

  function toggleTheme() {
    const next = theme === 'light' ? 'dark' : 'light';
    setTheme(next);
    try { localStorage.setItem('foogle-theme', next); }
    catch { /* UI preference remains active for this tab. */ }
  }

  function closeActivity() {
    setActivity(previous => ({ ...previous, open: false }));
    document.getElementById('activity-toggle')?.focus();
  }

  return <div className="app-layout">
    <aside className="sidebar">
      <Link to="/accounts/masters" className="brand" aria-label="Foogle 母号列表"><span className="brand-icon"><AppWindow size={20} aria-hidden="true" /></span>Foogle</Link>
      <nav className="navigation" aria-label="主导航">
        {navigation.map(group => <div className="nav-group" key={group.label}>
          <div className="nav-title">{group.label}</div>
          {group.links.filter(({ capability }) => !capability || session.data?.caps?.[capability])
            .map(({ to, label, icon: Icon }) => <NavLink key={to} to={to} className="nav-link"><Icon size={17} aria-hidden="true" />{label}</NavLink>)}
        </div>)}
      </nav>
      <div className="sidebar-footer">
        <a href="/qrs" target="_blank" rel="noreferrer" className="nav-link"><ScanLine size={16} aria-hidden="true" />扫码工作台</a>
        <a href="/" target="_blank" rel="noreferrer" className="nav-link"><ExternalLink size={16} aria-hidden="true" />旧版面板</a>
        <Button className="w-full justify-start" variant="quiet" loading={logout.isPending} loadingLabel="正在退出…" onClick={() => logout.mutate()}>
          <LogOut size={16} aria-hidden="true" />退出登录
        </Button>
      </div>
    </aside>
    <div className="main-content">
      <header className="topbar">
        <div className="flex flex-wrap items-center gap-2">
          <span className="topbar-title hidden sm:block">管理后台</span>
          {isDemo && <Badge tone="info">演示数据</Badge>}
        </div>
        <div className="actions ml-auto">
          {connection === 'connected' ? <Badge tone="success"><span className="h-1.5 w-1.5 rounded-full bg-current" />实时连接</Badge> : <Badge tone="warning">{connection === 'connecting' ? '连接中' : '实时连接重试中'}</Badge>}
          {snapshot.data && <Link to="/tasks" className="text-link hidden text-xs md:inline">运行 {runningJobs(snapshot.data.runtime)} · 排队 {snapshot.data.runtime.queued}</Link>}
          {!!snapshot.data?.runtime.manual && <Link to="/tasks?status=manual" className="hidden sm:inline-flex"><Badge tone="warning">待人工 {snapshot.data.runtime.manual}</Badge></Link>}
          <Button variant="quiet" aria-label={theme === 'light' ? '切换深色主题' : '切换浅色主题'} onClick={toggleTheme}>{theme === 'light' ? <Moon size={17} aria-hidden="true" /> : <Sun size={17} aria-hidden="true" />}</Button>
          {session.data?.user?.role === 'super' && <Button variant="danger" onClick={() => { stop.reset(); setConfirmStop(true); }}><Square size={13} aria-hidden="true" />全部停止</Button>}
          <Button id="activity-toggle" className="activity-toggle" aria-label="任务与日志侧栏" aria-expanded={activity.open} aria-controls="activity-panel" title="任务与日志侧栏"
            onClick={() => setActivity(previous => ({ ...previous, open: !previous.open }))}>
            <PanelRight size={16} aria-hidden="true" /><span className="hidden sm:inline">任务与日志</span>
          </Button>
        </div>
      </header>
      <div className="activity-workspace" data-panel-open={activity.open}>
        <main className="content"><Outlet /></main>
        <ActivityPanel open={activity.open} tab={activity.tab} runtime={snapshot.data?.runtime}
          onTab={tab => setActivity(previous => ({ ...previous, tab }))}
          onClose={closeActivity} />
      </div>
    </div>
    {confirmStop && <Dialog title="停止所有实例" onClose={() => { if (!stop.isPending) setConfirmStop(false); }}>
      <p>关闭所有已打开的窗口并结束容器工作台任务。其他已排队任务会继续执行，可能重新打开窗口。</p>
      {stop.error && <div className="mt-3"><Notice tone="danger">{errorMessage(stop.error)}</Notice></div>}
      <div className="actions mt-4 justify-end"><Button onClick={() => setConfirmStop(false)} disabled={stop.isPending}>取消</Button><Button variant="danger" disabled={stop.isPending} onClick={() => stop.mutate()}>{stop.isPending ? '正在停止…' : '停止所有实例'}</Button></div>
    </Dialog>}
  </div>;
}

const client = new QueryClient({ defaultOptions: {
  queries: { staleTime: 2000, retry: (attempt, error) => attempt < 1 && (!(error instanceof ApiError) || error.status >= 500) },
  mutations: { retry: false }
} });

createRoot(document.getElementById('root')!).render(<QueryClientProvider client={client}>
  <FeedbackProvider><LiveProvider><BrowserRouter basename="/app">
    <Routes><Route element={<Layout />}>
      <Route index element={<Navigate replace to="/accounts/masters" />} />
      <Route path="accounts/masters" element={<AccountsPage key="masters" kind="masters" />} />
      <Route path="accounts/children" element={<AccountsPage key="children" kind="children" />} />
      <Route path="accounts/external" element={<AccountArchivePage key="external" mode="external" />} />
      <Route path="accounts/deleted" element={<AccountArchivePage key="deleted" mode="deleted" />} />
      <Route path="overview" element={<OverviewPage />} />
      <Route path="tasks" element={<TasksPage />} />
      <Route path="pools" element={<PoolsPage />} />
      <Route path="proxies" element={<ProxiesPage />} />
      <Route path="automation" element={<AutomationPage />} />
      <Route path="users" element={<UsersPage />} />
      <Route path="channels" element={<ChannelsPage />} />
      <Route path="settings" element={<SettingsPage />} />
      <Route path="*" element={<PageHeader title="页面不存在"><Link to="/accounts/masters" className="text-link">返回账号列表</Link></PageHeader>} />
    </Route></Routes>
  </BrowserRouter></LiveProvider></FeedbackProvider>
</QueryClientProvider>);
