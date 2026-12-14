import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { Badge, Empty, Loading, Notice, PageHeader, Panel, RefreshButton } from '../ui';
import { poolProxyLabel } from './poolModel';

type PoolContainer = {
  id: string;
  name: string;
  proxyMasked: string;
  occupancy: number;
  capacity: number;
  assigned: number;
  deadCount: number;
  members: Array<{ id: string; email: string; dead: boolean }>;
};

export function PoolsPage() {
  const [params] = useSearchParams();
  const focused = params.get('pool');
  const pools = useQuery({
    queryKey: ['pools'],
    queryFn: ({ signal }) => api<{ containers: PoolContainer[] }>('/api/pool', { signal }),
  });
  const containers = pools.data?.containers ?? [];
  const visible = focused ? containers.filter(container => container.id === focused) : containers;

  return <>
    <PageHeader title="池容器" description="查看子号的容器归属和会话容量。死号计入总分配。">
      {focused && <Link className="text-link" to="/pools">查看全部容器</Link>}
      <RefreshButton disabled={pools.isFetching} onRefresh={() => pools.refetch()} />
    </PageHeader>

    {pools.isError && <Notice tone="danger">容器加载失败，{errorMessage(pools.error)}</Notice>}
    {pools.isPending && <Panel><Loading>正在加载容器…</Loading></Panel>}
    {pools.data && !visible.length && <Panel><Empty>{focused ? '找不到指定的容器' : <>还没有池容器。可在<Link className="text-link" to="/accounts/children">子号页</Link>导入或分配子号。</>}</Empty></Panel>}

    <div className="grid items-start gap-4 md:grid-cols-2 xl:grid-cols-3">
      {visible.map((container) => {
        const full = container.occupancy >= container.capacity;
        const nearlyFull = container.occupancy >= container.capacity * 0.8;
        return <Panel
          key={container.id}
          title={container.name}
          actions={full ? <Badge tone="warning">容量已满</Badge> : undefined}
        >
          <div className="grid gap-3 p-4">
            <p className="muted font-mono text-xs wrap-anywhere">{poolProxyLabel(container.proxyMasked)}</p>
            <div>
              <div className="flex items-baseline justify-between gap-3">
                <span className="muted">有效占用</span>
                <span className="text-lg font-bold tabular-nums">{container.occupancy}<span className="muted text-sm font-medium"> / {container.capacity}</span></span>
              </div>
              <progress
                className={`h-2 w-full ${full ? 'accent-[var(--ui-danger)]' : nearlyFull ? 'accent-[var(--ui-warning)]' : 'accent-[var(--ui-accent)]'}`}
                value={container.occupancy}
                max={container.capacity}
                aria-label={`${container.name} 有效占用`}
              />
            </div>
            <div className="actions">
              <Badge>总分配 {container.assigned}</Badge>
              <Badge tone={container.deadCount ? 'danger' : 'neutral'}>死号 {container.deadCount}</Badge>
            </div>
          </div>

          <div className="border-t border-[var(--ui-line)] p-4">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold">成员</h3>
              <Link className="text-link inline-flex items-center gap-1 text-sm" aria-label={`查看 ${container.name} 的子号`} to={`/accounts/children?pool=${encodeURIComponent(container.id)}`}>
                查看子号 <ArrowUpRight size={14} aria-hidden="true" />
              </Link>
            </div>
            {container.members.length > 0 ? <ul className="divide-y divide-[var(--ui-line)]">
              {container.members.map((member) => <li key={member.id} className="flex items-center justify-between gap-2 py-1.5 text-sm">
                <span className={`wrap-anywhere ${member.dead ? 'muted' : ''}`}>{member.email}</span>
                {member.dead && <Badge tone="danger">死号</Badge>}
              </li>)}
            </ul> : <p className="muted">空容器</p>}
          </div>
        </Panel>;
      })}
    </div>
  </>;
}
