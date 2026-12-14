import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { ApiError, api, errorMessage } from '../api';
import { useFeedback } from '../ui';
import { batchLabels } from './model';
import type { AccountSnapshot } from './model';

export function accountPath(id: string, action?: string) {
  return `/api/accounts/${encodeURIComponent(id)}${action ? `/${action}` : ''}`;
}

export function post<T>(path: string, body: unknown) {
  return api<T>(path, { method: 'POST', body });
}

export async function readAccounts(signal?: AbortSignal) {
  const snapshot = await api<AccountSnapshot>('/api/accounts?tree=1', { signal });
  return Array.isArray(snapshot.tree) || Array.isArray(snapshot.accounts)
    ? snapshot
    : api<AccountSnapshot>('/api/accounts', { signal });
}

export interface BatchResult {
  queued: number;
  skipped?: number | unknown[];
}

export function batchFeedback(label: string, result: BatchResult) {
  const skipped = Array.isArray(result.skipped) ? result.skipped.length : result.skipped ?? 0;
  return `${label}已入队 ${result.queued} 个任务${skipped ? `，跳过 ${skipped} 个` : ''}`;
}

const actionLabels: Record<string, string> = {
  ...batchLabels,
  familysetup: '开启家庭组与共享',
  familysync: '同步家庭成员',
  containerscan: '扫描池登录态',
  precheck: '人机复检',
  agprobe: '探测',
  agyquota: '查询额度',
  gcpunlock: '解锁 GCP',
  cloudcheck: '云检测',
  'mark-dead': '手动标记死号',
  'unmark-dead': '解除死号标记',
  'remove-children': '移除子号',
  'bind-container': '绑定 Roxy 窗口',
  'unbind-container': '解绑 Roxy 窗口',
  parent_removed: '解除母号关联',
  warmup: '预热',
  chain: '全链路',
  watchlogin: '监听登录'
};

export function actionLabel(action?: string) {
  return action ? actionLabels[action] || action : '—';
}

export function useAccountOperations() {
  const client = useQueryClient();
  const notify = useFeedback();
  const running = useRef(new Set<string>());
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());

  function refresh(id?: string) {
    const keys = [['accounts'], id ? ['account', id] : ['account'], ['overview'], ['pools'], ['jobs'], ['proxies'], ['channels']];
    void Promise.all(keys.map(queryKey => client.invalidateQueries({ queryKey })));
  }

  async function run<T>(key: string, work: () => Promise<T>): Promise<T | undefined> {
    if (running.current.has(key)) return;
    running.current.add(key);
    setPending(new Set(running.current));
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError && typeof error.payload.existingJobId === 'string') {
        notify('已有同一任务在队列中', 'info');
        void client.invalidateQueries({ queryKey: ['jobs'] });
      } else {
        notify(errorMessage(error), 'danger');
      }
    } finally {
      running.current.delete(key);
      setPending(new Set(running.current));
    }
  }

  function queue(id: string, action: string, params: Record<string, unknown> = {}) {
    return run(id, async () => {
      const result = await post<{ job?: { id: string } }>(accountPath(id, action), { params });
      refresh(id);
      notify(`已提交「${actionLabel(action)}」任务`, 'success');
      return result;
    });
  }

  return { pending, refresh, run, queue, notify };
}

export type AccountOperations = ReturnType<typeof useAccountOperations>;
