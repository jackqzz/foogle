import { Copy, ExternalLink } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { clock, useCopy } from '../accounts/account-display';
import { errorMessage } from '../api';
import { Badge, Button, Empty, Loading, Notice, PageHeader, Panel, RefreshButton } from '../ui';
import { useChannels } from './channels';
import { useSession } from './session';

export { useChannels } from './channels';
export type { Channel, ChannelsResponse } from './channels';

export function ChannelsPage() {
  const session = useSession();
  const canView = session.data?.caps?.console === true;
  const query = useChannels(canView);
  const [params, setParams] = useSearchParams();
  const search = params.get('q') || '';
  const term = search.trim().toLowerCase();
  const copy = useCopy();
  const snapshot = canView ? query.data : undefined;
  const error = session.error || (canView ? query.error : null);
  const rows = snapshot?.channels.filter(channel => channel.email.toLowerCase().includes(term) || channel.id.toLowerCase().includes(term)) || [];
  const stats = snapshot?.overview;

  return <>
    <PageHeader title="渠道">
      {session.data?.caps?.usersRead && <Link className="button button-secondary" to="/users?role=channel">管理渠道账号</Link>}
      {session.data?.caps?.scan && <a className="button button-secondary" href="/qrs" target="_blank" rel="noreferrer">
        <ExternalLink size={15} aria-hidden="true" />扫码工作台
      </a>}
      {canView && <RefreshButton disabled={query.isFetching} onRefresh={() => query.refetch({ throwOnError: true })} />}
    </PageHeader>
    {error && <div className="mb-4"><Notice tone="danger">{errorMessage(error)}</Notice></div>}
    {session.data && !canView && <Notice tone="warning">当前账号无法查看渠道汇总。</Notice>}
    {(session.isPending || (canView && query.isPending)) && <Panel><Loading>正在加载渠道…</Loading></Panel>}
    {stats && <dl className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6" aria-label="渠道统计">
      {[
        ['渠道总数', stats.channels], ['今日活跃渠道', stats.activeToday],
        ['今日扫码', stats.today], ['累计扫码', stats.total],
        ['已归属账号', stats.accounts], ['公共池账号', stats.unbound],
      ].map(([label, value]) => <div key={label} className="panel p-4">
        <dt className="text-xs font-semibold text-muted">{label}</dt>
        <dd className="metric-number mt-2 text-ink">{value.toLocaleString('zh-CN')}</dd>
      </div>)}
    </dl>}
    {snapshot && <Panel title="渠道账号" actions={<input className="field sm:w-64" type="search" aria-label="搜索渠道" placeholder="搜索邮箱或渠道 ID"
      value={search} onChange={event => {
        const next = new URLSearchParams(params);
        if (event.target.value) next.set('q', event.target.value);
        else next.delete('q');
        setParams(next, { replace: true });
      }} />}>
      {rows.length > 0 ? <div className="table-scroll">
        <table className="data-table" aria-label="渠道账号">
          <thead><tr><th scope="col">邮箱</th><th scope="col">渠道 ID</th><th scope="col">归属账号</th><th scope="col">今日扫码</th>
            <th scope="col">累计扫码</th><th scope="col">最近扫码</th><th scope="col">创建时间</th></tr></thead>
          <tbody>{rows.map(channel => <tr key={channel.id}>
            <td><div className="flex min-w-38 flex-wrap items-center gap-2 font-semibold wrap-anywhere">
              {channel.email}{channel.disabled && <Badge tone="warning">已停用</Badge>}
            </div></td>
            <td><div className="flex items-center gap-1.5 whitespace-nowrap"><code>{channel.id}</code>
              <Button variant="quiet" aria-label={`复制 ${channel.email} 的渠道 ID`} onClick={() => void copy(channel.id, '渠道 ID')}>
                <Copy size={15} aria-hidden="true" />
              </Button>
            </div></td>
            <td className="tabular-nums">{channel.accounts}</td>
            <td className="tabular-nums">{channel.today}</td>
            <td className="tabular-nums">{channel.total}</td>
            <td className="whitespace-nowrap">{clock(channel.lastAt)}</td>
            <td className="whitespace-nowrap">{clock(channel.createdAt)}</td>
          </tr>)}</tbody>
        </table>
      </div> : <Empty>{term ? '没有匹配的渠道' : '暂无渠道账号'}</Empty>}
    </Panel>}
  </>;
}
