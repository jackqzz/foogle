import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, errorMessage } from '../api';
import { useJobs } from '../live';
import { Badge, Button, Loading, Notice, PageHeader, Panel, RefreshButton, useFeedback } from '../ui';
import { activeImportJobs, automationFields, automationPatch, PIPELINE_STEPS, PIPELINE_STEP_LABELS } from './automationModel';
import type { AutomationFields, AutomationGroup } from './automationModel';
import { pushProxyModes, pushTargetReady, pushTargetsKey } from './pushModel';
import type { PushTarget } from './pushModel';
import { configKey } from './settingsModel';
import type { SettingsConfig, SettingsResponse } from './settingsModel';

function AutomationCard<K extends AutomationGroup>({ group, title, description, baseline, status, fields }: {
  group: K;
  title: string;
  description: string;
  baseline: AutomationFields[K];
  status: ReactNode;
  fields: (form: AutomationFields[K], update: <F extends keyof AutomationFields[K]>(
    field: F, value: AutomationFields[K][F],
  ) => void) => ReactNode;
}) {
  const [changes, setChanges] = useState<Partial<AutomationFields[K]>>({});
  const client = useQueryClient();
  const notify = useFeedback();
  const save = useMutation({
    mutationFn: (body: SettingsConfig) => api<{ config: SettingsConfig }>('/api/config', { method: 'PATCH', body }),
    onSuccess: async ({ config }) => {
      await client.cancelQueries({ queryKey: configKey });
      client.setQueryData<SettingsResponse>(configKey, (current) => current && {
        ...current,
        config: { ...current.config, [group]: config[group] },
      });
      setChanges({});
      notify(`${title}已保存`, 'success');
      await client.invalidateQueries({ queryKey: configKey });
    },
  });
  const form = { ...baseline, ...changes };
  function update<F extends keyof AutomationFields[K]>(field: F, value: AutomationFields[K][F]) {
    setChanges((previous) => {
      const next = { ...previous };
      // 数组字段（如 steps）按内容比较，否则引用不等会让「未改动」误判成有改动
      const base = baseline[field];
      const same = Array.isArray(value) && Array.isArray(base)
        ? value.length === base.length && value.every((v, i) => v === base[i])
        : value === base;
      if (same) delete next[field];
      else next[field] = value;
      return next;
    });
  }

  return <Panel title={title} actions={<Badge tone={baseline.enabled ? 'success' : 'neutral'}>
    {baseline.enabled ? '已启用' : '已停用'}
  </Badge>}>
    <form noValidate onSubmit={(event) => {
      event.preventDefault();
      if (Object.keys(changes).length && !save.isPending) save.mutate(automationPatch(group, changes));
    }}>
      <fieldset disabled={save.isPending} className="grid min-w-0 gap-3 p-4">
        <p className="text-xs leading-relaxed text-muted">{description}</p>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={form.enabled} onChange={event => update('enabled', event.currentTarget.checked)} />
          启用{title}
        </label>
        {fields(form, update)}
        {save.error && <Notice tone="danger">保存失败，{errorMessage(save.error)}</Notice>}
      </fieldset>
      <div className="grid gap-3 border-t border-line px-4 py-3">
        <div className="grid gap-2 text-xs leading-relaxed text-muted" role="status">{status}</div>
        <Button className="justify-self-end" variant="primary" type="submit" aria-label={`保存${title}`}
          disabled={!Object.keys(changes).length} loading={save.isPending} loadingLabel="正在保存…">保存</Button>
      </div>
    </form>
  </Panel>;
}

function RuntimeStatus({ state, summary, empty = '尚未运行' }: {
  state?: { lastAt: number; error?: string }; summary?: ReactNode; empty?: string;
}) {
  return <>
    {state?.lastAt ? <p>上次运行 <time dateTime={new Date(state.lastAt).toISOString()}>
      {new Date(state.lastAt).toLocaleString('zh-CN', { hour12: false })}
    </time> · {summary}</p> : <p>{empty}</p>}
    {state?.error && <Notice tone="warning">{state.error}</Notice>}
  </>;
}

export function AutomationPage() {
  const query = useQuery({
    queryKey: configKey,
    queryFn: ({ signal }) => api<SettingsResponse>('/api/config', { signal }),
    refetchInterval: 15_000,
    gcTime: 0,
  });
  const targets = useQuery({
    queryKey: pushTargetsKey,
    queryFn: ({ signal }) => api<{ targets: PushTarget[] }>('/api/push/targets', { signal }),
  });
  const jobs = useJobs('', true);
  const options = targets.data?.targets ?? [];
  const fields = query.data && automationFields(query.data.config);
  const meta = query.data?.meta;

  return <>
    <PageHeader title="自动化">
      <RefreshButton disabled={query.isFetching || targets.isFetching || jobs.isFetching} onRefresh={() => Promise.all([
        query.refetch(), targets.refetch(), jobs.refetch(),
      ])}>刷新状态</RefreshButton>
    </PageHeader>
    {query.isError && <div className="mb-4"><Notice tone="danger">自动化配置读取失败，{errorMessage(query.error)}</Notice></div>}
    {query.isPending && <Panel><Loading>正在读取自动化配置…</Loading></Panel>}
    {fields && meta && <div className="grid items-start gap-4 xl:grid-cols-2">
      <AutomationCard group="autoImport" title="导入流水线" baseline={fields.autoImport}
        description="新导入账号按批次执行登录、反重力授权和 GCP 解锁，导入时手动选择的动作优先。"
        status={jobs.isPending ? '正在读取最近任务…' : jobs.isError ? '最近任务读取失败' : <>
          <p>最近任务中的导入流水线 · 排队和执行 {activeImportJobs(jobs.data.jobs)} 项</p>
          <Link className="text-link justify-self-start" to="/tasks">查看任务</Link>
        </>}
        fields={(form, update) => <div className="grid gap-3">
          <label>作用范围
            <select className="field" value={form.scope} onChange={(event) => update('scope', event.currentTarget.value)}>
              <option value="all">全部新导入账号</option><option value="children">仅子号</option>
            </select>
          </label>
          <div className="grid gap-1">
            <span className="text-xs text-muted">后续动作（按顺序执行）</span>
            {PIPELINE_STEPS.map((step) => <label className="flex items-center gap-2" key={step}>
              <input type="checkbox" checked={form.steps.includes(step)}
                disabled={step === 'login' /* 登录是后续一切的前置，固定必选 */}
                onChange={(event) => {
                  const next = event.currentTarget.checked
                    ? PIPELINE_STEPS.filter((s) => form.steps.includes(s) || s === step)
                    : PIPELINE_STEPS.filter((s) => form.steps.includes(s) && s !== step);
                  update('steps', next);
                }} />
              {PIPELINE_STEP_LABELS[step]}
            </label>)}
          </div>
          {form.steps.includes('gcpunlock') && <label>GCP 解锁方式
            <select className="field" value={form.gcpAuto ? 'auto' : 'manual'}
              onChange={(event) => update('gcpAuto', event.currentTarget.value === 'auto')}>
              <option value="manual">人工扫码（扫码台）</option>
              <option value="auto">自动代发（需先配置 API Key，按次计费）</option>
            </select>
          </label>}
        </div>} />

      <AutomationCard group="autoAssign" title="母号自动拉子号" baseline={fields.autoAssign}
        description="周期巡检后，为符合条件且有空席的母号分配子号，并排入家庭邀请。"
        status={<RuntimeStatus state={meta.autoAssign} empty="尚未运行，随周期巡检后执行"
          summary={meta.autoAssign && `处理母号 ${meta.autoAssign.masters} · 分配子号 ${meta.autoAssign.assigned} · 跳过 ${meta.autoAssign.skipped}`} />}
        fields={(form, update) => <label>每个空闲母号分配子号数
          <input type="number" className="field" min={1} max={5} value={form.perMaster}
            onChange={(event) => update('perMaster', event.currentTarget.value)} />
        </label>} />

      <AutomationCard group="autoPush" title="账号自动推送号池" baseline={fields.autoPush}
        description="推送已授权且已加入家庭的活跃子号。已有的 5 小时和周额度窗口都须有空余。缺少额度记录时会安排探测，推送失败会在下一轮重试。"
        status={<RuntimeStatus state={meta.autoPush}
          summary={meta.autoPush && <>
            入库 {meta.autoPush.pushed} · 已存在 {meta.autoPush.duplicated} · 失败 {meta.autoPush.failed} · 跳过 {meta.autoPush.skipped}
            {!!meta.autoPush.quotaBlocked && `（因额度跳过 ${meta.autoPush.quotaBlocked}）`}
          </>} />}
        fields={(form, update) => <div className="grid gap-3">
          <label>推送周期（分钟）<input className="field" type="number" min={1} max={1440} value={form.intervalMin}
            onChange={(event) => update('intervalMin', event.currentTarget.value)} /></label>
          <label>推送目标号池<select className="field" value={form.target} onChange={(event) => update('target', event.currentTarget.value)}>
            <option value="all">全部启用的目标</option>
            {form.target !== 'all' && !options.some((target) => target.id === form.target) &&
              <option value={form.target}>{form.target}（当前配置）</option>}
            {options.map((target) => <option value={target.id} key={target.id}>
              {target.name}{!target.enabled ? '（已停用）' : !pushTargetReady(target) ? '（配置未完成）' : ''}
            </option>)}
          </select></label>
          <label>出口代理<select className="field" value={form.proxyMode} onChange={(event) => update('proxyMode', event.currentTarget.value)}>
            {Object.entries(pushProxyModes).map(([mode, label]) => <option value={mode} key={mode}>{label}</option>)}
          </select></label>
          {targets.isError && <Notice tone="warning">推送目标读取失败，{errorMessage(targets.error)}</Notice>}
          {targets.isSuccess && !options.some(pushTargetReady) && <p className="text-xs text-muted">
            暂无可用推送目标。<Link className="text-link" to="/settings">前往设置</Link>
          </p>}
        </div>} />

      <AutomationCard group="autoUnlock" title="自动解锁 GCP" baseline={fields.autoUnlock}
        description="周期为已授权、未解锁且无人工认领的子号/独立号排自动解锁：验证页出码即提交短信代发 API（按次计费）。母号不参与；需在设置页配置代发 API Key；人工认领中的会话不受影响。"
        status={<RuntimeStatus state={meta.autoUnlock} empty="尚未运行"
          summary={meta.autoUnlock && `入队 ${meta.autoUnlock.queued} · 跳过 ${meta.autoUnlock.skipped}`} />}
        fields={(form, update) => <label>扫描周期（分钟）<input className="field" type="number" min={1} max={1440} value={form.intervalMin}
          onChange={(event) => update('intervalMin', event.currentTarget.value)} /></label>} />

      <AutomationCard group="autoProbe" title="周期死号清理" baseline={fields.autoProbe}
        description="定期对有授权的账号安排探测。启用自动清理后，符合条件的死号子号及独立号会被清理。"
        status={<RuntimeStatus state={meta.autoProbe} empty="尚未巡检"
          summary={meta.autoProbe && `探测入队 ${meta.autoProbe.queued} · 直接删除 ${meta.autoProbe.directDeleted} · 排队移出家庭 ${meta.autoProbe.kicked}`} />}
        fields={(form, update) => <>
          <label>探测间隔（分钟）<input className="field" type="number" min={5} value={form.intervalMin}
            onChange={(event) => update('intervalMin', event.currentTarget.value)} /></label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={form.autoClean}
            onChange={(event) => update('autoClean', event.currentTarget.checked)} />探测到死号时自动清理</label>
        </>} />
    </div>}
  </>;
}
