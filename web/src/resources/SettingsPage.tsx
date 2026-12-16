import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Save } from 'lucide-react';
import { useState } from 'react';
import type { ChangeEvent } from 'react';
import { api, errorMessage } from '../api';
import { Button, Loading, Notice, PageHeader, Panel, RefreshButton, useFeedback } from '../ui';
import { ProbeFeedback } from './ProbeFeedback';
import type { ProbeResponse } from './ProbeFeedback';
import { PushTargetsSettings } from './PushTargetsSettings';
import { pushTargetsKey } from './pushModel';
import { configKey, countryChoices, settingsFields, settingsPatch, smsService } from './settingsModel';
import type { Country, SettingsConfig, SettingsFields, SettingsResponse } from './settingsModel';

type CountryCatalog = {
  items: Country[];
  fetchedAt: number;
  source: string;
  fromCache: boolean;
  error?: string;
};

type SmsCredentials = { apiKey: string; service: string; country: number };
type SmsSendCredentials = { apiKey: string; baseUrl: string };
type CheckboxField = 'headless' | 'keepBrowserOpenOnError' | 'smsEnabled' | 'smsAutoCancel' | 'matrixrouterEnabled' | 'bykeyEnabled';
type TextField = Exclude<keyof SettingsFields, CheckboxField>;

const countryKey = ['sms-countries'];
const browserModes = {
  roxy: 'Roxy 指纹浏览器',
  sidecar: 'Sidecar 真实 Chrome',
  edge: 'Edge（CDP 接管）',
  chrome: 'Playwright 托管 Chrome',
  chromium: '内置 Chromium',
  attach: '接入已有 CDP 端点',
  ads: 'AdsPower 指纹浏览器',
};
const catalogSources: Record<string, string> = { seed: '内置目录', getCountries: '平台目录', getPrices: '平台报价' };

function smsError(message: string) {
  if (/BAD_KEY/i.test(message)) return 'API Key 无效';
  if (/NO_KEY|api_key/i.test(message)) return '请填写接码平台 API Key';
  if (/NO_BALANCE/i.test(message)) return '余额不足';
  if (/NETWORK|HTTP_5/i.test(message)) return '接码平台暂时无法访问';
  return message;
}

export function SettingsPage() {
  const client = useQueryClient();
  const notify = useFeedback();
  const [changes, setChanges] = useState<Partial<SettingsFields>>({});
  const query = useQuery({
    queryKey: configKey,
    queryFn: ({ signal }) => api<SettingsResponse>('/api/config', { signal }),
    gcTime: 0,
  });
  const catalog = useQuery({
    queryKey: countryKey,
    queryFn: ({ signal }) => api<CountryCatalog>('/api/sms/countries', { signal }),
    enabled: !!query.data,
    staleTime: 60000,
  });
  const save = useMutation({
    gcTime: 0,
    mutationFn: async (body: SettingsConfig) => {
      await client.cancelQueries({ queryKey: configKey });
      return api<{ config: SettingsConfig }>('/api/config', { method: 'PATCH', body });
    },
    onSuccess: async ({ config }) => {
      await client.cancelQueries({ queryKey: configKey });
      client.setQueryData<SettingsResponse>(configKey, (old) => old && { ...old, config });
      setChanges({});
      notify('设置已保存', 'success');
      await Promise.all([
        client.invalidateQueries({ queryKey: configKey }),
        client.invalidateQueries({ queryKey: ['overview'] }),
        client.invalidateQueries({ queryKey: pushTargetsKey }),
      ]);
    },
  });
  const refreshCatalog = useMutation({
    gcTime: 0,
    mutationFn: async (body: SmsCredentials) => {
      await client.cancelQueries({ queryKey: countryKey });
      return api<CountryCatalog>('/api/sms/countries', { method: 'POST', body });
    },
    onSuccess: (data) => { client.setQueryData(countryKey, data); },
  });
  const balance = useMutation({
    gcTime: 0,
    mutationFn: (body: SmsCredentials) => api<{ balance: number }>('/api/sms/balance', { method: 'POST', body }),
  });
  const roxyProbe = useMutation({
    gcTime: 0,
    mutationFn: (body: { baseUrl: string; apiKey: string }) =>
      api<ProbeResponse>('/api/roxy/probe', { method: 'POST', body }),
  });
  const smsSendBalance = useMutation({
    gcTime: 0,
    mutationFn: (body: SmsSendCredentials) =>
      api<{ ok: boolean; available?: number; used?: number; total?: number;
        auto_buy?: boolean; auto_buy_pack?: number; wallet_short?: number | string | null;
        wallet?: { currency?: string; balance?: string; unit_price?: string; can_buy?: number } | null;
        error?: string; detail?: string }>('/api/smssend/balance', { method: 'POST', body }),
  });

  if (!query.data) return <>
    <PageHeader title="运行设置">
      <RefreshButton onRefresh={() => query.refetch()} disabled={query.isFetching} loadingLabel="重新加载中…">重新加载</RefreshButton>
    </PageHeader>
    {query.isError
      ? <Notice tone="danger">设置加载失败，{errorMessage(query.error)}</Notice>
      : <Panel><Loading>正在加载设置…</Loading></Panel>}
  </>;

  const baseline = settingsFields(query.data.config);
  const form = { ...baseline, ...changes };
  const patch = settingsPatch(baseline, changes, query.data.config.push);
  const hasChanges = Object.keys(patch).length > 0;
  const meta = query.data.meta;

  function update<K extends keyof SettingsFields>(name: K, value: SettingsFields[K]) {
    setChanges((previous) => {
      const next = { ...previous };
      if (value === baseline[name]) delete next[name];
      else next[name] = value;
      return next;
    });
    if (name === 'smsApiKey' || name === 'smsService' || name === 'smsCountry') {
      if (!balance.isIdle) balance.reset();
      if (!refreshCatalog.isIdle) refreshCatalog.reset();
    }
    if (name === 'roxyBaseUrl' || name === 'roxyApiKey') roxyProbe.reset();
  }

  function textField(name: TextField) {
    return {
      value: form[name],
      onChange: (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => update(name, event.currentTarget.value),
    };
  }

  function checkbox(name: CheckboxField) {
    return {
      checked: form[name],
      onChange: (event: ChangeEvent<HTMLInputElement>) => update(name, event.currentTarget.checked),
    };
  }

  function smsCredentials(): SmsCredentials {
    return { apiKey: form.smsApiKey.trim(), service: smsService(form.smsService), country: Number(form.smsCountry) || 0 };
  }

  const countries = countryChoices(catalog.data?.items ?? [], form.smsCountry);
  const catalogError = refreshCatalog.error ?? catalog.error;
  const smsBusy = refreshCatalog.isPending || balance.isPending;

  return <form noValidate onSubmit={(event) => {
    event.preventDefault();
    if (hasChanges && !save.isPending) save.mutate(patch);
  }}>
    <PageHeader title="运行设置" description={
      <span>Node {meta.node} · Chrome {meta.chromeMajor} · 运行实例 {meta.liveSessions}</span>
    }>
      <Button variant="primary" type="submit" disabled={!hasChanges} loading={save.isPending} loadingLabel="正在保存…">
        <Save size={15} aria-hidden="true" />保存设置
      </Button>
    </PageHeader>

    <fieldset className="grid min-w-0 gap-4" disabled={save.isPending}>
      {query.isError && <Notice tone="warning">设置回读失败，{errorMessage(query.error)}</Notice>}
      {save.isError && <Notice tone="danger">保存设置失败，{errorMessage(save.error)}</Notice>}
      <Panel title="浏览器与运行">
        <div className="section-grid p-4">
          <label>并发实例数<input className="field" type="number" min={1} max={16} {...textField('maxConcurrentInstances')} /></label>
          <label>浏览器模式<select className="field" {...textField('browserMode')}>
            {!(form.browserMode in browserModes) && <option value={form.browserMode}>{form.browserMode}</option>}
            {Object.entries(browserModes).map(([mode, label]) => <option value={mode} key={mode}>{label}</option>)}
          </select></label>
          <label>CDP 端点（attach 模式）<input className="field" placeholder="http://127.0.0.1:9222" {...textField('attachEndpoint')} /></label>
          <label>Roxy API 地址<input className="field" placeholder="http://192.168.1.120:50000" disabled={roxyProbe.isPending} {...textField('roxyBaseUrl')} /></label>
          <label>Roxy API Key<input type="password" className="field" autoComplete="new-password" disabled={roxyProbe.isPending} {...textField('roxyApiKey')} /></label>
          <label>AdsPower API 地址<input className="field" placeholder="http://192.168.1.120:50325" {...textField('adsBaseUrl')} /></label>
          <label>AdsPower API Key<input type="password" className="field" autoComplete="off" {...textField('adsApiKey')} /></label>
          <div className="grid content-start gap-3 pt-1">
            <label className="flex items-center gap-2"><input type="checkbox" {...checkbox('headless')} />无头模式</label>
            <label className="flex items-center gap-2"><input type="checkbox" {...checkbox('keepBrowserOpenOnError')} />失败时保留窗口供人工处理</label>
          </div>
        </div>
        <div className="grid gap-2 border-t border-line px-4 py-3">
          <Button className="justify-self-start" loading={roxyProbe.isPending} loadingLabel="测试中…" onClick={() => roxyProbe.mutate({
            baseUrl: form.roxyBaseUrl.trim(), apiKey: form.roxyApiKey.trim(),
          })}>测试 Roxy 连通性</Button>
          <p className="text-xs text-muted">可直接测试当前输入。API Key 留空或保留掩码时使用已保存的 Key。</p>
          <ProbeFeedback result={roxyProbe.data} error={roxyProbe.error} />
        </div>
      </Panel>

      <Panel title="代理与家庭组">
        <div className="section-grid p-4">
          <label>一级代理出口（链式，可留空）<input className="field" autoComplete="off" placeholder="socks5://host:port" {...textField('proxyUpstream')} /></label>
          <label>单代理绑定账号数上限<input className="field" type="number" min={1} max={20} {...textField('proxyMaxAccounts')} /></label>
          <label className="col-span-full">家庭邀请目标邮箱<input className="field" placeholder="a@example.test, b@example.test" {...textField('familyInvitees')} /></label>
        </div>
      </Panel>

      <Panel title="接码平台">
        <fieldset className="min-w-0" disabled={smsBusy}>
          <div className="section-grid p-4">
            <label className="col-span-full flex items-center gap-2"><input type="checkbox" {...checkbox('smsEnabled')} />启用自动接码（SMSBower）</label>
            <label>接码平台 API Key<input type="password" className="field" autoComplete="off" {...textField('smsApiKey')} /></label>
            <label>服务代码<input className="field" placeholder="go（Google）" {...textField('smsService')} /></label>
            <label>国家<select className="field" {...textField('smsCountry')}>
              {countries.map(({ id, name, price, count }) => <option key={id} value={id}>
                {id} · {name}{price != null ? ` · ¥${price}` : ''}{count != null ? `（${count}）` : ''}
              </option>)}
            </select></label>
            <label>单号最低价<input className="field" type="number" step="0.001" placeholder="留空不限" {...textField('smsMinPrice')} /></label>
            <label>单号最高价<input className="field" type="number" step="0.01" placeholder="留空不限" {...textField('smsMaxPrice')} /></label>
            <label>单号等码上限（秒）<input className="field" type="number" min={30} max={900} {...textField('smsTimeoutSeconds')} /></label>
            <label>最多换号数<input className="field" type="number" min={1} max={10} {...textField('smsMaxNumbers')} /></label>
            <label className="flex items-center gap-2"><input type="checkbox" {...checkbox('smsAutoCancel')} />失败自动退款（2 分钟内排队延时取消）</label>
          </div>
          <div className="actions border-t border-[var(--ui-line)] px-4 py-3">
            <Button onClick={() => refreshCatalog.mutate(smsCredentials())} loading={refreshCatalog.isPending} loadingLabel="刷新中…">
              <RefreshCw size={15} aria-hidden="true" />刷新国家
            </Button>
            <Button onClick={() => balance.mutate(smsCredentials())} loading={balance.isPending} loadingLabel="查询中…">测余额</Button>
            <span className="muted text-xs" role="status">
              {catalog.data
                ? `${catalog.data.items.length} 个国家 · ${catalogSources[catalog.data.source] ?? catalog.data.source}${catalog.data.fromCache ? '（缓存）' : ''}${catalog.data.fetchedAt ? ` · ${new Date(catalog.data.fetchedAt).toLocaleString('zh-CN')}` : ''}`
                : catalog.isFetching ? '正在读取国家目录…' : ''}
            </span>
          </div>
        </fieldset>
        {(catalogError || catalog.data?.error || balance.data || balance.isError) && <div className="grid gap-2 px-4 pb-4" aria-live="polite">
          {catalogError
            ? <Notice tone="warning">国家目录加载失败，{smsError(errorMessage(catalogError))}</Notice>
            : catalog.data?.error && <Notice tone="warning">{smsError(catalog.data.error)}</Notice>}
          {balance.isSuccess && <Notice tone="success">余额 {balance.data.balance}</Notice>}
          {balance.isError && <Notice tone="danger">余额查询失败，{smsError(errorMessage(balance.error))}</Notice>}
        </div>}
      </Panel>

      <Panel title="短信代发余额查询">
        <div className="section-grid p-4">
          <label>代发 API Key<input type="password" className="field" autoComplete="off" placeholder="smsk_live_ / smsk_test_" {...textField('smsSendApiKey')} /></label>
          <label>接口地址<input className="field" placeholder="https://redeem.laoshirenvip.com/api/sms/v1" {...textField('smsSendBaseUrl')} /></label>
        </div>
        <div className="actions border-t border-[var(--ui-line)] px-4 py-3">
          <Button onClick={() => smsSendBalance.mutate({ apiKey: form.smsSendApiKey.trim(), baseUrl: form.smsSendBaseUrl.trim() })}
            loading={smsSendBalance.isPending} loadingLabel="查询中…">测余额</Button>
          <span className="muted text-xs">Key 配置后详情页「自动解锁」可用（验证页出码自动代发，按次计费）；默认「解锁 GCP」仍走人工扫码。</span>
        </div>
        {(smsSendBalance.data || smsSendBalance.isError) && <div className="grid gap-2 px-4 pb-4" aria-live="polite">
          {smsSendBalance.isError && <Notice tone="danger">余额查询失败，{errorMessage(smsSendBalance.error)}</Notice>}
          {smsSendBalance.data && (smsSendBalance.data.ok
            ? <Notice tone="success">
                次数包：可用 {smsSendBalance.data.available ?? '?'} 次 · 已用 {smsSendBalance.data.used ?? '?'} · 共 {smsSendBalance.data.total ?? '?'}
                {smsSendBalance.data.wallet && <> · 钱包 ¥{smsSendBalance.data.wallet.balance}
                  {smsSendBalance.data.wallet.can_buy != null && `（可再购 ${smsSendBalance.data.wallet.can_buy} 次，单价 ¥${smsSendBalance.data.wallet.unit_price ?? '?'}）`}</>}
                {smsSendBalance.data.auto_buy && ` · 次数用尽自动购买（每包 ${smsSendBalance.data.auto_buy_pack ?? 20} 次）`}
                {!smsSendBalance.data.wallet && ' · 未绑主站钱包'}
                {smsSendBalance.data.wallet_short != null && ` · 距下一包还差 ¥${smsSendBalance.data.wallet_short}`}
              </Notice>
            : <Notice tone="warning">{smsSendBalance.data.error || smsSendBalance.data.detail || '查询失败'}</Notice>)}
        </div>}
      </Panel>
      <PushTargetsSettings form={form} update={update} />
    </fieldset>
  </form>;
}
