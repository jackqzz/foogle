import type { AutomationConfig, AutomationMeta } from './automationModel';

export type PushTargetConfig = {
  name?: string;
  type?: string;
  format?: string;
  enabled?: boolean;
  baseUrl?: string;
  token?: string;
  group?: string;
  username?: string;
  password?: string;
  batch?: string;
};

type PushConfig = { targets?: Partial<Record<string, PushTargetConfig>> };

export type SettingsConfig = AutomationConfig & {
  maxConcurrentInstances?: number;
  browserMode?: string;
  headless?: boolean;
  keepBrowserOpenOnError?: boolean;
  attachEndpoint?: string;
  roxy?: { baseUrl?: string; apiKey?: string };
  adspower?: { baseUrl?: string; apiKey?: string };
  proxy?: { upstream?: string; maxAccountsPerProxy?: number };
  family?: { invitees?: string[] };
  push?: PushConfig;
  sms?: {
    enabled?: boolean;
    apiKey?: string;
    service?: string;
    country?: number;
    minPrice?: number | null;
    maxPrice?: number | null;
    codeTimeoutMs?: number;
    maxNumbers?: number;
    autoCancelOnFail?: boolean;
  };
  smsSend?: {
    enabled?: boolean;
    apiKey?: string;
    baseUrl?: string;
    autoSend?: boolean;
  };
};

export type SettingsResponse = {
  config: SettingsConfig;
  meta: AutomationMeta & { node: string; chromeMajor: number; liveSessions: number };
};

export const configKey = ['config'];

export function settingsFields(config: SettingsConfig) {
  const { roxy, adspower, proxy, family, sms, smsSend } = config;
  const { matrixrouter, bykey } = config.push?.targets ?? {};
  return {
    maxConcurrentInstances: String(config.maxConcurrentInstances ?? 3),
    browserMode: config.browserMode || 'sidecar',
    headless: Boolean(config.headless),
    keepBrowserOpenOnError: config.keepBrowserOpenOnError !== false,
    attachEndpoint: config.attachEndpoint ?? '',
    roxyBaseUrl: roxy?.baseUrl ?? '',
    roxyApiKey: roxy?.apiKey ?? '',
    adsBaseUrl: adspower?.baseUrl ?? '',
    adsApiKey: adspower?.apiKey ?? '',
    proxyUpstream: proxy?.upstream ?? '',
    proxyMaxAccounts: String(proxy?.maxAccountsPerProxy ?? 3),
    familyInvitees: family?.invitees?.join(', ') ?? '',
    smsEnabled: Boolean(sms?.enabled),
    smsApiKey: sms?.apiKey ?? '',
    smsService: sms?.service || 'go',
    smsCountry: String(sms?.country ?? 0),
    smsMinPrice: String(sms?.minPrice ?? ''),
    smsMaxPrice: String(sms?.maxPrice ?? ''),
    smsTimeoutSeconds: String(Math.round((sms?.codeTimeoutMs || 90000) / 1000)),
    smsMaxNumbers: String(sms?.maxNumbers ?? 2),
    smsAutoCancel: sms?.autoCancelOnFail !== false,
    smsSendEnabled: Boolean(smsSend?.enabled),
    smsSendApiKey: smsSend?.apiKey ?? '',
    smsSendBaseUrl: smsSend?.baseUrl ?? '',
    smsSendAutoSend: smsSend?.autoSend !== false,
    matrixrouterEnabled: matrixrouter?.enabled !== false,
    matrixrouterBaseUrl: matrixrouter?.baseUrl ?? '',
    matrixrouterToken: matrixrouter?.token ?? '',
    matrixrouterGroup: matrixrouter?.group || 'shared',
    bykeyEnabled: bykey?.enabled !== false,
    bykeyBaseUrl: bykey?.baseUrl ?? '',
    bykeyUsername: bykey?.username ?? '',
    bykeyPassword: bykey?.password ?? '',
    bykeyBatch: bykey?.batch ?? '',
  };
}

export type SettingsFields = ReturnType<typeof settingsFields>;

function changedGroup<T extends object>(fields: T): T | undefined {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length) return Object.fromEntries(entries) as T;
}

export function smsService(value: string) {
  return value.trim() || 'go';
}

export function settingsPatch(baseline: SettingsFields, changes: Partial<SettingsFields>, push?: PushConfig): SettingsConfig {
  function edit<K extends keyof SettingsFields>(key: K) {
    const value = changes[key];
    return value !== baseline[key] ? value : undefined;
  }

  const concurrency = edit('maxConcurrentInstances');
  const maxAccounts = edit('proxyMaxAccounts');
  const service = edit('smsService');
  const country = edit('smsCountry');
  const minPrice = edit('smsMinPrice');
  const maxPrice = edit('smsMaxPrice');
  const seconds = edit('smsTimeoutSeconds');
  const maxNumbers = edit('smsMaxNumbers');
  const bykey = changedGroup({
    enabled: edit('bykeyEnabled'),
    baseUrl: edit('bykeyBaseUrl')?.trim(),
    username: edit('bykeyUsername')?.trim(),
    password: edit('bykeyPassword')?.trim(),
    batch: edit('bykeyBatch')?.trim(),
  });
  const savedByKey = push?.targets?.bykey;
  const targets = changedGroup({
    matrixrouter: changedGroup({
      enabled: edit('matrixrouterEnabled'),
      baseUrl: edit('matrixrouterBaseUrl')?.trim(),
      token: edit('matrixrouterToken')?.trim(),
      group: edit('matrixrouterGroup'),
    }),
    bykey: bykey && (savedByKey?.type ? bykey : {
      ...bykey,
      name: savedByKey?.name || 'ByKey',
      type: 'agyopen',
    }),
  });

  return changedGroup({
    maxConcurrentInstances: concurrency === undefined ? undefined : Number(concurrency) || 3,
    browserMode: edit('browserMode'),
    headless: edit('headless'),
    keepBrowserOpenOnError: edit('keepBrowserOpenOnError'),
    attachEndpoint: edit('attachEndpoint')?.trim(),
    roxy: changedGroup({
      baseUrl: edit('roxyBaseUrl')?.trim(),
      apiKey: edit('roxyApiKey')?.trim(),
    }),
    adspower: changedGroup({
      baseUrl: edit('adsBaseUrl')?.trim(),
      apiKey: edit('adsApiKey')?.trim(),
    }),
    proxy: changedGroup({
      upstream: edit('proxyUpstream')?.trim(),
      maxAccountsPerProxy: maxAccounts === undefined ? undefined : Math.max(1, Number(maxAccounts) || 3),
    }),
    family: changedGroup({
      invitees: edit('familyInvitees')?.split(/[,;\s]+/).filter(Boolean),
    }),
    push: targets && { targets },
    sms: changedGroup({
      enabled: edit('smsEnabled'),
      apiKey: edit('smsApiKey')?.trim(),
      service: service === undefined ? undefined : smsService(service),
      country: country === undefined ? undefined : Number(country) || 0,
      minPrice: minPrice === undefined ? undefined : minPrice === '' ? null : Number(minPrice),
      maxPrice: maxPrice === undefined ? undefined : maxPrice === '' ? null : Number(maxPrice),
      codeTimeoutMs: seconds === undefined ? undefined : Math.max(30, Number(seconds) || 90) * 1000,
      maxNumbers: maxNumbers === undefined ? undefined : Math.max(1, Number(maxNumbers) || 2),
      autoCancelOnFail: edit('smsAutoCancel'),
    }),
    smsSend: changedGroup({
      enabled: edit('smsSendEnabled'),
      apiKey: edit('smsSendApiKey')?.trim(),
      baseUrl: edit('smsSendBaseUrl')?.trim(),
      autoSend: edit('smsSendAutoSend'),
    }),
  }) ?? {};
}

export type Country = { id: number; name: string; price?: number | null; count?: number | null };

export function countryChoices(items: Country[], selected: string) {
  const id = Number(selected);
  if (items.some((country) => country.id === id)) return items;
  return [{ id, name: '当前配置' }, ...items];
}
