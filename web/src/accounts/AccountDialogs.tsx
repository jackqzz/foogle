import { useQuery } from '@tanstack/react-query';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, errorMessage } from '../api';
import { configKey } from '../resources/settingsModel';
import type { SettingsResponse } from '../resources/settingsModel';
import { Badge, Button, Dialog, Empty, Loading, Notice, useFeedback } from '../ui';
import { accountPath, batchFeedback, post } from './account-requests';
import { roleLabels, useCopy } from './account-display';
import { accountImportBody, masterAssignment, textExportPath } from './model';
import type { Account, AccountKind, FamilyMember, ImportAction, ImportIssue, ImportResult, TextExportScope } from './model';

const importActions = { warmup: '预热访问', login: '登录' } as const;

const importOutcomes: Record<string, string> = {
  added: '新增', updated: '更新', skipped: '跳过', conflict: '冲突', error: '错误'
};

const importIssueLabels: Record<string, string> = {
  bad_json: 'JSON 格式有误', bad_role: '无法识别角色', no_email: '无法识别邮箱',
  orphan_child: '子号缺少母号', cycle: '母子关系成环', parent_is_child: '归属账号为子号',
  unknown_parent: '找不到母号', has_children: '账号已有子号', already_child: '账号已属于其他母号'
};

function ImportIssues({ title, items }: { title: string; items: ImportIssue[] }) {
  if (!items.length) return null;
  return <details open={title !== '警告'} className="rounded-md border border-line px-3 py-2 text-sm">
    <summary className="cursor-pointer font-semibold">{title}（{items.length}）</summary>
    <ul className="mt-2 space-y-1 text-xs">
      {items.map((issue, index) => {
        const reason = issue.reason || issue.code || '';
        const message = importIssueLabels[reason] || issue.message || reason || '请检查对应的导入内容';
        return <li key={index} className="wrap-anywhere">{[issue.line ? `第 ${issue.line} 行` : '', issue.email, message].filter(Boolean).join(' · ')}</li>;
      })}
    </ul>
  </details>;
}

function ImportPreview({ result }: { result: ImportResult }) {
  return <div className="grid gap-3">
    <div className="actions">
      <Badge tone="success">新增 {result.added}</Badge>
      <Badge tone="info">更新 {result.updated}</Badge>
      <Badge>跳过 {result.skipped}</Badge>
      <Badge tone={result.conflicts.length ? 'danger' : 'neutral'}>冲突 {result.conflicts.length}</Badge>
    </div>
    {result.items.length > 0 && <ul className="max-h-52 divide-y divide-line overflow-auto rounded-md border border-line text-xs">
      {result.items.map((item, index) => <li className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2" key={index}>
        {item.line != null && <span className="muted">第 {item.line} 行</span>}
        <span className="wrap-anywhere font-medium">{item.email}</span>
        {item.role && <span className="muted">{roleLabels[item.role]}</span>}
        {item.parentEmail && <span className="muted wrap-anywhere">归属 {item.parentEmail}</span>}
        <Badge tone={item.action === 'added' ? 'success' : item.action === 'conflict' || item.action === 'error' ? 'danger' : 'neutral'}>
          {importOutcomes[item.action || ''] || '待处理'}
        </Badge>
      </li>)}
    </ul>}
    {result.groups.length > 0 && <details className="rounded-md border border-line px-3 py-2">
      <summary className="cursor-pointer text-sm font-semibold">分组预览（{result.groups.length}）</summary>
      <ul className="mt-2 max-h-48 space-y-3 overflow-auto text-xs">
        {result.groups.map((group, index) => <li key={group.master?.id || index}>
          <span className="font-semibold">{group.master?.email || '未识别母号'}</span>
          {!!group.children?.length && <ul className="mt-1 space-y-1 pl-4 text-muted">{group.children.map(child => <li key={child.id}>{child.email}</li>)}</ul>}
        </li>)}
      </ul>
    </details>}
    <ImportIssues title="冲突" items={result.conflicts} />
    <ImportIssues title="错误" items={result.errors} />
    <ImportIssues title="警告" items={result.warnings} />
  </div>;
}

export function ImportDialog({ kind, onClose, onImported }: {
  kind: AccountKind; onClose: () => void; onImported: (batch?: string) => void;
}) {
  const [text, setText] = useState('');
  const [proxy, setProxy] = useState('');
  const [after, setAfter] = useState<ImportAction | ''>('');
  const [preview, setPreview] = useState<ImportResult>();
  const [previewing, setPreviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const savingRef = useRef(false);
  const notify = useFeedback();
  const settings = useQuery({
    queryKey: configKey,
    queryFn: ({ signal }) => api<SettingsResponse>('/api/config', { signal }),
    gcTime: 0
  });
  const policy = settings.data?.config.autoImport;

  function resetPreview() {
    request.current?.abort();
    setPreview(undefined);
    setError('');
    setPreviewing(false);
  }

  const loadPreview = useCallback(async () => {
    if (!text.trim() || savingRef.current) return;
    window.clearTimeout(timer.current);
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setPreviewing(true);
    setError('');
    try {
      const result = await api<ImportResult>('/api/accounts/import', {
        method: 'POST',
        body: accountImportBody({ kind, text, proxy }, true),
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      if (result.dryRun !== true || result.warnings.some(warning => warning.code === 'dry_run_unsupported')) {
        setPreview(undefined);
        setError('后端返回了非预览结果，请刷新账号列表后核对。');
        return;
      }
      setPreview(result);
    } catch (failure) {
      if (!controller.signal.aborted) {
        setPreview(undefined);
        setError(`预览失败 · ${errorMessage(failure)}`);
      }
    } finally {
      if (request.current === controller) request.current = null;
      if (!controller.signal.aborted) setPreviewing(false);
    }
  }, [kind, text, proxy]);

  useEffect(() => {
    if (text.trim()) timer.current = window.setTimeout(() => void loadPreview(), 700);
    return () => {
      window.clearTimeout(timer.current);
      request.current?.abort();
    };
  }, [loadPreview, text]);

  async function commit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!preview || previewing || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    let result: ImportResult;
    try {
      result = await post<ImportResult>('/api/accounts/import', accountImportBody({
        kind, text, proxy, afterAction: after || undefined
      }, false));
    } catch (failure) {
      setError(`导入失败 · ${errorMessage(failure)}`);
      savingRef.current = false;
      setSaving(false);
      return;
    }

    onImported(result.autoImportBatch);
    const exhausted = result.proxyAssign?.exhausted?.length ?? 0;
    const assigned = result.proxyAssign?.assigned || 0;
    const summary = `导入完成 · 新增 ${result.added} · 更新 ${result.updated} · 跳过 ${result.skipped}`
      + (result.conflicts.length ? ` · 冲突 ${result.conflicts.length}` : '')
      + (assigned ? ` · 分配代理 ${assigned} 个` : '')
      + (exhausted ? ` · ${exhausted} 个账号缺可用代理` : '');
    const jobs = result.importJobs;
    const feedback = jobs ? `。${batchFeedback(importActions[jobs.action], jobs)}`
      : result.autoImportJobs ? `。自动流水线已入队 ${result.autoImportJobs} 个账号`
        : after ? '。后端未返回入队结果' : '';
    const hasWarnings = exhausted || result.conflicts.length || result.errors.length || jobs?.skipped || (after && !jobs?.queued);
    onClose();
    notify(summary + feedback, hasWarnings ? 'warning' : 'success');
  }

  const isMaster = kind === 'masters';
  function loadSample() {
    const sample = isMaster ? 'master@example.test----sample-password' : 'member@example.test----sample-password';
    if (text === sample) return;
    resetPreview();
    setText(sample);
  }

  return <Dialog title={isMaster ? '导入母号' : '导入子号'} onClose={() => { if (!saving) onClose(); }}>
    <form onSubmit={event => void commit(event)} className="grid gap-4">
      <Notice>{isMaster ? '母号导入会跳过文本中标为子号的行。' : '普通行导入为子号，首次使用浏览器时分配池容器。'}</Notice>
      <label>账号文本
        <textarea className="field min-h-32 resize-y font-mono text-xs" placeholder="邮箱----密码----辅助邮箱----2FA" spellCheck={false}
          autoComplete="off" value={text} disabled={saving} onChange={event => { resetPreview(); setText(event.target.value); }} />
      </label>
      <div className="section-grid">
        <label>默认代理（可选）
          <input type="password" className="field" autoComplete="off" placeholder="留空则从代理池分配" value={proxy} disabled={saving}
            onChange={event => { resetPreview(); setProxy(event.target.value); }} />
        </label>
        <label>导入后自动动作
          <select className="field" value={after} disabled={saving} onChange={event => setAfter(event.target.value as ImportAction | '')}>
            <option value="">按自动化设置</option>
            {Object.entries(importActions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
          <span className="muted text-xs">{after ? '此次导入按所选动作入队。'
            : settings.isPending ? '正在读取流水线设置…'
              : settings.isError ? '暂未读取到流水线设置。'
                : policy?.enabled && !(isMaster && policy.scope === 'children') ? '新增账号进入自动流水线。' : '当前设置下，此类导入无需入队。'}</span>
        </label>
      </div>
      <div className="actions justify-between">
        <Button variant="quiet" disabled={saving} onClick={loadSample}>填入示例</Button>
        <Button onClick={() => void loadPreview()} disabled={!text.trim() || saving} loading={previewing} loadingLabel="预览中…">预览</Button>
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
      {preview && !previewing && <ImportPreview result={preview} />}
      <div className="actions justify-end">
        <Button disabled={saving} onClick={onClose}>取消</Button>
        <Button type="submit" variant="primary" disabled={!preview || previewing} loading={saving} loadingLabel="导入中…">确认导入</Button>
      </div>
    </form>
  </Dialog>;
}

const exportScopeLabels: Record<TextExportScope, string> = {
  all: '全部账号', masters: '仅母号', children: '仅子号', standalone: '仅独立号', by_parent: '指定母号下的子号'
};

type TextExportResult = { text: string; count: number; ids: string[] };

export function TextExportDialog({ ids, masters, onClose, onMarked }: {
  ids: string[]; masters: Account[]; onClose: () => void; onMarked: (ids: string[]) => void;
}) {
  const [scope, setScope] = useState<TextExportScope>('all');
  const [parent, setParent] = useState(masters[0]?.id ?? '');
  const [result, setResult] = useState<TextExportResult & { path: string }>();
  const [error, setError] = useState<{ path: string; message: string }>();
  const [busy, setBusy] = useState<'copy' | 'mark'>();
  const [markError, setMarkError] = useState('');
  const output = useRef<HTMLTextAreaElement>(null);
  const copy = useCopy();
  const notify = useFeedback();
  const path = textExportPath(ids, scope, parent);

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    setResult(undefined);
    setError(undefined);
    setMarkError('');
    void api<TextExportResult>(path, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setResult({ path, ...data }); })
      .catch(failure => { if (!controller.signal.aborted) setError({ path, message: errorMessage(failure) }); });
    return () => controller.abort();
  }, [path]);

  const current = result?.path === path ? result : undefined;
  const failure = error?.path === path ? error.message : '';

  async function copyExport(mark: boolean) {
    if (busy || !current?.text || (mark && !current.ids?.length)) return;
    if (mark && !window.confirm(`将导出的 ${current.count} 个账号移至「外部账号」？`)) return;
    setBusy(mark ? 'mark' : 'copy');
    setMarkError('');
    try {
      if (!await copy(current.text, ` ${current.count} 个账号`)) {
        output.current?.select();
        return;
      }
      if (mark) {
        const response = await post<{ marked: number }>('/api/accounts/external', { ids: current.ids, on: true, by: 'export' });
        onMarked(current.ids);
        onClose();
        notify(`已复制导出内容并标记 ${response.marked} 个外部账号`, 'success');
      }
    } catch (error) {
      setMarkError(`已复制导出内容。标记外部失败 · ${errorMessage(error)}`);
    } finally {
      setBusy(undefined);
    }
  }

  return <Dialog title="导出账号（文本）" onClose={() => { if (!busy) onClose(); }}>
    <div className="grid gap-4">
      {ids.length ? <Notice>按列表勾选导出 {ids.length} 个账号。</Notice> : <div className="section-grid">
        <label>导出范围
          <select className="field" value={scope} disabled={Boolean(busy)} onChange={event => setScope(event.target.value as TextExportScope)}>
            {Object.entries(exportScopeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        {scope === 'by_parent' && <label>选择母号
          <select className="field" value={parent} disabled={Boolean(busy)} onChange={event => setParent(event.target.value)}>
            {masters.map(master => <option key={master.id} value={master.id}>{master.email}</option>)}
          </select>
        </label>}
      </div>}
      {failure ? <Notice tone="danger">{failure}</Notice> : !path ? <Empty>没有可供选择的母号</Empty> : !current ? <Loading>正在生成导出内容…</Loading> : <label>
        导出 {current.count} 个账号 · 邮箱----密码----辅助邮箱----2FA----RT
        <textarea ref={output} readOnly spellCheck={false} autoComplete="off" className="field min-h-48 resize-y font-mono text-xs" value={current.text} />
      </label>}
      {markError && <Notice tone="danger">{markError}</Notice>}
      <div className="actions justify-end">
        <Button onClick={onClose} disabled={Boolean(busy)}>关闭</Button>
        <Button disabled={!current?.text || busy === 'mark'} loading={busy === 'copy'} loadingLabel="正在复制…" onClick={() => void copyExport(false)}>复制全部</Button>
        <Button variant="primary" disabled={!current?.text || !current.ids?.length || busy === 'copy'} loading={busy === 'mark'}
          loadingLabel="正在导出…" onClick={() => void copyExport(true)}>导出并标记外部</Button>
      </div>
    </div>
  </Dialog>;
}

export function AssignMasterDialog({ ids, masters, onClose, onAssigned, validate }: {
  ids: string[]; masters: Account[]; onClose: () => void; onAssigned: () => void; validate: () => boolean;
}) {
  const [parentEmail, setParentEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const notify = useFeedback();

  async function assign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const body = masterAssignment(ids, parentEmail);
    if (busy || !body) return;
    if (!validate()) {
      setError('可见范围已变化，请重新选择账号。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await post<{ updated: number; errors?: { id: string; error: string }[] }>('/api/accounts/batch-edit', body);
      const errors = result.errors ?? [];
      if (result.updated) onAssigned();
      if (errors.length) {
        setError(`成功 ${result.updated} 个，失败 ${errors.length} 个 · ${errors[0].error}`);
        return;
      }
      onClose();
      notify(parentEmail ? `已将 ${result.updated} 个账号划分给 ${parentEmail}` : `已解除 ${result.updated} 个账号的母号关联`, 'success');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title="划分母号" onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={event => void assign(event)} className="grid gap-4">
      <Notice>将此归属应用于所选的 {ids.length} 个子号或独立号。</Notice>
      <label>归属母号
        <select className="field" disabled={busy} value={parentEmail} onChange={event => setParentEmail(event.target.value)}>
          <option value="">解除关联</option>
          {masters.map(master => <option key={master.id} value={master.email}>{master.email}</option>)}
        </select>
      </label>
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="actions justify-end"><Button onClick={onClose} disabled={busy}>取消</Button><Button type="submit" variant="primary" loading={busy} loadingLabel="保存中…">确认划分</Button></div>
    </form>
  </Dialog>;
}

export function SupplementDialog({ masterId, member, onClose, onSaved }: {
  masterId: string; member: FamilyMember; onClose: () => void; onSaved: () => void;
}) {
  const [fields, setFields] = useState({ email: member.email || '', password: '', recovery: '', totp: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const notify = useFeedback();

  function splitLine(text: string) {
    const values = (text.includes('----') ? text.split('----') : text.split('|')).map(value => value.trim());
    if (values.length < 2) return;
    const [email, password, recovery, totp] = values;
    setFields(previous => ({ email, password, recovery: recovery ?? previous.recovery, totp: totp ?? previous.totp }));
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    const body = {
      email: fields.email.trim().toLowerCase(), password: fields.password.trim(),
      recovery: fields.recovery.trim(), totp: fields.totp.trim(), memberName: member.name
    };
    try {
      const result = await post<{ created: boolean }>(accountPath(masterId, 'supplement-child'), body);
      onSaved();
      onClose();
      notify(`${body.email} 已纳管（${result.created ? '新建' : '更新'}）`, 'success');
    } catch (failure) {
      setError(errorMessage(failure));
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={`补充子号 · ${member.name}`} onClose={() => { if (!busy) onClose(); }}>
    <form onSubmit={event => void save(event)} className="grid gap-4">
      <label>粘贴整行（可选）
        <input type="password" className="field" placeholder="邮箱----密码----辅助邮箱----2FA" autoComplete="off" disabled={busy} onChange={event => splitLine(event.target.value)} />
      </label>
      <div className="section-grid">
        <label>邮箱<input className="field" type="email" autoComplete="off" required disabled={busy} value={fields.email} onChange={event => setFields({ ...fields, email: event.target.value })} /></label>
        <label>密码<input className="field" type="password" autoComplete="new-password" required disabled={busy} value={fields.password} onChange={event => setFields({ ...fields, password: event.target.value })} /></label>
        <label>辅助邮箱<input className="field" type="email" autoComplete="off" disabled={busy} value={fields.recovery} onChange={event => setFields({ ...fields, recovery: event.target.value })} /></label>
        <label>2FA 密钥<input className="field" type="password" autoComplete="off" disabled={busy} value={fields.totp} onChange={event => setFields({ ...fields, totp: event.target.value })} /></label>
      </div>
      {error && <Notice tone="danger">{error}</Notice>}
      <div className="actions justify-end"><Button onClick={onClose} disabled={busy}>取消</Button><Button type="submit" variant="primary" disabled={busy}>{busy ? '保存中…' : '保存子号'}</Button></div>
    </form>
  </Dialog>;
}
