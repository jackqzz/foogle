import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Plus, RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { clock, useCopy } from '../accounts/account-display';
import { api, deferLoginRedirect, errorMessage } from '../api';
import { Badge, Button, Dialog, Empty, Loading, Notice, PageHeader, Panel, RefreshButton, useFeedback } from '../ui';
import type { Tone } from '../ui';
import type { ChannelStats } from './channels';
import { useSession } from './session';
import type { SessionCaps, SystemUser, UserRole } from './session';

type RoleOption = { id: UserRole; label: string };
type UserRow = SystemUser & Partial<ChannelStats>;
type UsersResponse = { users: UserRow[]; roles: RoleOption[] };
type UserAction = { kind: 'create' } | { kind: 'reset'; user: UserRow; self: boolean } | { kind: 'role' | 'delete'; user: UserRow };

const createCapability: Record<UserRole, keyof SessionCaps> = {
  super: 'usersCreateSuper', admin: 'usersCreateAdmin', channel: 'usersCreateChannel',
};
const roleTones: Record<UserRole, Tone> = { super: 'warning', admin: 'info', channel: 'neutral' };

function newPassword() {
  const characters = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const bytes = crypto.getRandomValues(new Uint32Array(24));
  return Array.from(bytes, value => characters[value % characters.length]).join('');
}

function PasswordDialog({ user, self = false, roles, onClose, onChanged }: {
  user?: SystemUser; self?: boolean; roles: RoleOption[]; onClose: () => void; onChanged: () => void;
}) {
  const notify = useFeedback();
  const copy = useCopy();
  const output = useRef<HTMLInputElement>(null);
  const releaseLoginRedirect = useRef<ReturnType<typeof deferLoginRedirect>>(undefined);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<UserRole | ''>(() => roles.find(option => option.id === 'channel')?.id || roles[0]?.id || '');
  const [password, setPassword] = useState(newPassword);
  const [result, setResult] = useState<{ email: string; password: string }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const allowed = Boolean(user || roles.some(option => option.id === role));

  useEffect(() => () => releaseLoginRedirect.current?.(), []);

  function close() {
    if (busy) return;
    if (self && result) releaseLoginRedirect.current?.(true);
    onClose();
  }

  function copyPassword(value: string) {
    void copy(value, '密码').then(copied => { if (!copied) output.current?.select(); });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!allowed || busy) return;
    const secret = password.trim();
    if (secret.length < 8) { setError('密码至少 8 位'); return; }
    setError('');
    setBusy(true);
    try {
      if (self) releaseLoginRedirect.current = deferLoginRedirect();
      const response = await api<{ user: SystemUser; password: string }>(user ? `/api/users/${user.id}` : '/api/users', user
        ? { method: 'PATCH', body: { password: secret } }
        : { method: 'POST', body: { email: email.trim(), role, password: secret } });
      setPassword('');
      if (user) {
        setResult({ email: response.user.email, password: response.password });
      } else {
        onClose();
        notify(`已创建账号 ${response.user.email}`, 'success');
      }
      if (!self) onChanged();
    } catch (failure) {
      releaseLoginRedirect.current?.();
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={result ? '密码已重置' : user ? '重置密码' : '创建账号'} onClose={close}>
    {result ? <div className="grid gap-4">
      <p className="wrap-anywhere">{result.email}</p>
      <Notice>请复制新密码。此密码仅在此处展示。</Notice>
      <label>新密码<input ref={output} className="field font-mono" readOnly spellCheck={false} autoComplete="off" value={result.password} /></label>
      <div className="actions justify-end">
        <Button onClick={close}>{self ? '重新登录' : '完成'}</Button>
        <Button variant="primary" onClick={() => copyPassword(result.password)}><Copy size={15} aria-hidden="true" />复制密码</Button>
      </div>
    </div> : <form className="grid gap-4" autoComplete="off" onSubmit={event => void save(event)}>
      {user ? <>
        <p className="wrap-anywhere">{user.email}</p>
        {self && <Notice>重置密码会结束当前登录会话。请先复制新密码。</Notice>}
      </> : <>
        <label>邮箱<input className="field" type="email" required maxLength={200} value={email} disabled={busy} onChange={event => setEmail(event.target.value)} /></label>
        <label>角色<select className="field" aria-label="角色" value={role} disabled={busy} onChange={event => setRole(event.target.value as UserRole)}>
          {roles.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select></label>
        <Notice>请在创建前复制密码。</Notice>
      </>}
      <div>
        <label>新密码<input ref={output} className="field font-mono" required minLength={8} value={password} disabled={busy}
          autoComplete="off" autoCapitalize="none" spellCheck={false} onChange={event => setPassword(event.target.value)} /></label>
        <div className="actions mt-2">
          <Button disabled={busy} onClick={() => setPassword(newPassword())}><RefreshCw size={15} aria-hidden="true" />生成密码</Button>
          <Button disabled={busy || !password.trim()} onClick={() => copyPassword(password.trim())}><Copy size={15} aria-hidden="true" />复制密码</Button>
        </div>
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="actions justify-end">
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button type="submit" variant="primary" loading={busy} loadingLabel="正在保存…" disabled={!allowed}>{user ? '确认重置' : '创建账号'}</Button>
      </div>
    </form>}
  </Dialog>;
}

function UserActionDialog({ kind, user, roles, onClose, onChanged }: {
  kind: 'role' | 'delete'; user: UserRow; roles: RoleOption[]; onClose: () => void; onChanged: () => void;
}) {
  const notify = useFeedback();
  const [role, setRole] = useState(user.role);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const deleting = kind === 'delete';
  const title = deleting ? '删除账号' : '修改角色';
  function close() { if (!busy) onClose(); }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || (!deleting && role === user.role)) return;
    setError('');
    setBusy(true);
    try {
      await api(`/api/users/${user.id}`, deleting ? { method: 'DELETE' } : { method: 'PATCH', body: { role } });
      onChanged();
      onClose();
      notify(deleting ? '账号已删除' : '角色已更新', 'success');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={title} onClose={close}>
    <form className="grid gap-4" onSubmit={event => void save(event)}>
      <p className="wrap-anywhere">{user.email}</p>
      {deleting ? <Notice tone="warning">删除后，该账号名下的 Google 账号将返回公共池。</Notice> :
        <label>新角色<select className="field" aria-label="新角色" value={role} disabled={busy} onChange={event => setRole(event.target.value as UserRole)}>
          {roles.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select></label>}
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="actions justify-end">
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button type="submit" variant={deleting ? 'danger' : 'primary'} loading={busy} loadingLabel="正在保存…" disabled={!deleting && role === user.role}>
          {deleting ? '确认删除' : '保存角色'}
        </Button>
      </div>
    </form>
  </Dialog>;
}

export function UsersPage() {
  const session = useSession();
  const caps = session.data?.caps;
  const me = session.data?.user;
  const canRead = caps?.usersRead === true;
  const query = useQuery({
    queryKey: ['users'], queryFn: ({ signal }) => api<UsersResponse>('/api/users', { signal }), enabled: canRead,
  });
  const client = useQueryClient();
  const copy = useCopy();
  const [params, setParams] = useSearchParams();
  const [action, setAction] = useState<UserAction>();

  const snapshot = canRead ? query.data : undefined;
  const roles = snapshot?.roles ?? [];
  const creatableRoles = roles.filter(option => caps?.[createCapability[option.id]]);
  const search = params.get('q') || '';
  const term = search.trim().toLowerCase();
  const selectedRole = roles.find(option => option.id === params.get('role'))?.id || '';
  const rows = snapshot?.users.filter(user => (!selectedRole || user.role === selectedRole)
    && (user.email.toLowerCase().includes(term) || user.id.toLowerCase().includes(term))) ?? [];
  const error = session.error || (canRead ? query.error : null);

  function setFilter(name: 'q' | 'role', value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    setParams(next, { replace: true });
  }

  function refreshAffected() {
    for (const key of ['users', 'channels', 'accounts', 'account', 'overview']) {
      void client.invalidateQueries({ queryKey: [key] });
    }
  }

  return <>
    <PageHeader title="系统账号">
      {canRead && <RefreshButton disabled={query.isFetching} onRefresh={() => query.refetch({ throwOnError: true })} />}
      {creatableRoles.length > 0 && <Button variant="primary" onClick={() => setAction({ kind: 'create' })}><Plus size={16} aria-hidden="true" />创建账号</Button>}
    </PageHeader>
    {error && <div className="mb-4"><Notice tone="danger">{errorMessage(error)}</Notice></div>}
    {session.data && !canRead && <Notice tone="warning">当前账号无法查看系统账号。</Notice>}
    {(session.isPending || (canRead && query.isPending)) && <Panel><Loading>正在加载系统账号…</Loading></Panel>}
    {snapshot && <Panel title={<span className="flex items-center gap-2">账号列表 <Badge>{rows.length}</Badge></span>} actions={<div className="actions w-full sm:w-auto">
      <input className="field sm:w-56" aria-label="搜索系统账号" type="search" placeholder="搜索邮箱或账号 ID" value={search}
        onChange={event => setFilter('q', event.target.value)} />
      <select className="field sm:w-36" aria-label="筛选角色" value={selectedRole} onChange={event => setFilter('role', event.target.value)}>
        <option value="">全部角色</option>{roles.map(role => <option key={role.id} value={role.id}>{role.label}</option>)}
      </select>
    </div>}>
      {rows.length ? <div className="table-scroll">
        <table className="data-table" aria-label="系统账号">
          <thead><tr><th scope="col">邮箱</th><th scope="col">角色</th><th scope="col">账号 ID</th><th scope="col">归属账号</th>
            <th scope="col">累计扫码</th><th scope="col">创建时间</th><th scope="col">操作</th></tr></thead>
          <tbody>{rows.map(user => {
            const self = user.id === me?.id;
            const channel = user.role === 'channel';
            return <tr key={user.id}>
              <td><div className="flex min-w-38 flex-wrap items-center gap-2 font-semibold wrap-anywhere">
                {user.email}{self && <Badge tone="info">当前登录</Badge>}{user.disabled && <Badge tone="warning">已停用</Badge>}
              </div></td>
              <td><Badge tone={roleTones[user.role]}>{user.roleLabel}</Badge></td>
              <td><div className="flex items-center gap-1.5 whitespace-nowrap"><code>{user.id}</code>
                <Button variant="quiet" aria-label={`复制 ${user.email} 的账号 ID`} onClick={() => void copy(user.id, '账号 ID')}>
                  <Copy size={15} aria-hidden="true" />
                </Button>
              </div></td>
              <td className="tabular-nums">{channel ? user.accounts ?? 0 : '—'}</td>
              <td className="tabular-nums">{channel ? user.total ?? 0 : '—'}</td>
              <td className="whitespace-nowrap">{clock(user.createdAt)}</td>
              <td><div className="actions min-w-max">
                {caps?.usersPasswordChange && <Button onClick={() => setAction({ kind: 'reset', user, self })}>重置密码</Button>}
                {!self && caps?.usersRoleChange && <Button onClick={() => setAction({ kind: 'role', user })}>修改角色</Button>}
                {!self && caps?.usersDelete && <Button variant="danger" onClick={() => setAction({ kind: 'delete', user })}>删除</Button>}
              </div></td>
            </tr>;
          })}</tbody>
        </table>
      </div> : <Empty>{term || selectedRole ? '没有符合条件的账号' : '暂无系统账号'}</Empty>}
    </Panel>}
    {action?.kind === 'create' && creatableRoles.length > 0 && <PasswordDialog roles={creatableRoles}
      onClose={() => setAction(undefined)} onChanged={refreshAffected} />}
    {action?.kind === 'reset' && (action.self || caps?.usersPasswordChange) && <PasswordDialog user={action.user} self={action.self} roles={[]}
      onClose={() => setAction(undefined)} onChanged={refreshAffected} />}
    {action?.kind === 'role' && caps?.usersRoleChange && <UserActionDialog kind="role" user={action.user} roles={roles}
      onClose={() => setAction(undefined)} onChanged={refreshAffected} />}
    {action?.kind === 'delete' && caps?.usersDelete && <UserActionDialog kind="delete" user={action.user} roles={roles}
      onClose={() => setAction(undefined)} onChanged={refreshAffected} />}
  </>;
}
