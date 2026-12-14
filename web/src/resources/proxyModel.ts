export const proxyStatuses = {
  ok: { label: '正常', tone: 'success' },
  fail: { label: '失效', tone: 'danger' },
  unchecked: { label: '未检测', tone: 'neutral' },
} as const;

export type ProxyStatus = keyof typeof proxyStatuses;

export function proxyFilter(value: string | null): ProxyStatus | '' {
  return value === 'ok' || value === 'fail' || value === 'unchecked' ? value : '';
}

export function proxyRows<T extends { status: string }>(items: T[], status: string | null) {
  const filter = proxyFilter(status);
  return filter ? items.filter((item) => item.status === filter) : items;
}

export function selectedProxyIds(rows: { id: string }[], selected: ReadonlySet<string>) {
  return rows.filter((row) => selected.has(row.id)).map((row) => row.id);
}

export function proxyPoolOwners(assignedTo: string[] = []) {
  return assignedTo.filter(id => id.startsWith('pool:')).map(id => id.slice('pool:'.length));
}

export type Assignment = {
  assigned: number;
  exhausted: string[];
  reclaimed: number;
};

export function assignmentFeedback({ assigned, exhausted, reclaimed }: Assignment) {
  const messages: string[] = [];
  if (assigned) messages.push(`已为 ${assigned} 个账号分配代理`);
  if (exhausted.length) messages.push(`${exhausted.length} 个账号待分配`);
  if (reclaimed) messages.push(`回收 ${reclaimed} 条绑定`);
  const tone = exhausted.length ? 'warning' : messages.length ? 'success' : 'info';
  return { message: messages.join('，') || '没有需要分配代理的账号', tone } as const;
}
