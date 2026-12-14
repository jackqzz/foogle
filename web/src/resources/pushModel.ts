export type PushTarget = {
  id: string;
  name: string;
  type: string;
  baseUrl: string;
  group: string;
  format: string;
  enabled: boolean;
  tokenSet: boolean;
};

export const pushTargetsKey = ['push-targets'];

export const pushProxyModes = {
  keep: '保持账号当前代理',
  pool: '从代理池随机取',
  none: '不带代理',
};

export type PushProxyMode = keyof typeof pushProxyModes;

export type PushSelection = { id: string; email: string; authorized: boolean };

export function pushTargetReady(target: PushTarget) {
  return target.enabled && target.tokenSet && Boolean(target.baseUrl.trim());
}

export function pushRequest(selection: PushSelection[], target: PushTarget | undefined, proxyMode: PushProxyMode) {
  const ids = selection.filter((account) => account.authorized).map((account) => account.id);
  if (!ids.length || !target || !pushTargetReady(target)) return null;
  return { ids, target: target.id, format: target.format, proxyMode };
}

type PushResultRow = {
  id: string;
  email: string;
  ok: boolean;
  duplicate?: boolean;
  skipped?: boolean;
  error?: string;
  note?: string;
  remoteId?: string;
};

export type PushResult = {
  target: string;
  pushed: number;
  duplicate: number;
  failed: number;
  aborted: boolean;
  results: PushResultRow[];
};

type PushStatus = 'pushed' | 'duplicate' | 'skipped' | 'failed' | 'unreported';
type PushOutcome = Pick<PushResultRow, 'id' | 'email' | 'note' | 'remoteId'> & {
  status: PushStatus;
  detail?: string;
};

export function pushSummary(selection: PushSelection[], result: PushResult) {
  const byId = new Map(result.results.map((row) => [row.id, row]));
  const counts = { pushed: 0, duplicate: 0, skipped: 0, failed: 0, unreported: 0 };
  const rows = selection.map((account): PushOutcome => {
    const { id, email } = account;
    const row = byId.get(id);
    if (row) {
      const status = row.skipped ? 'skipped' : row.duplicate ? 'duplicate' : row.ok ? 'pushed' : 'failed';
      return { id, email, status, detail: row.error, note: row.note, remoteId: row.remoteId };
    }
    if (!account.authorized) return { id, email, status: 'skipped', detail: '无授权凭证' };
    return { id, email, status: 'unreported', detail: result.aborted ? '批次中断后未返回结果' : '服务端未返回此账号的结果' };
  });
  for (const row of rows) counts[row.status]++;
  return { rows, counts, aborted: result.aborted };
}
