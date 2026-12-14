import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useEffect, useState } from 'react';
import type { PropsWithChildren } from 'react';
import { api } from './api';
import { watchEvents } from './runtime';
import type { Connection, Job, Log, Runtime } from './runtime';

export type Overview = {
  generatedAt: number;
  accounts: { total: number; masters: number; children: number; standalone: number; loggedIn: number; byStatus: Record<string, number>; unassigned: number; dead: number };
  statusLabels: Record<string, string>;
  runtime: Runtime & { manual: number };
  browser: { total: number; alive: number };
  proxies: { total: number; assigned: number; free: number; bad: number };
  pools: { total: number; occupancy: number; assigned: number; capacity: number; full: number; withoutProxy: number };
  alerts: { code: string; count: number }[];
};

export function useOverview() {
  return useQuery({ queryKey: ['overview'], queryFn: ({ signal }) => api<Overview>('/api/overview', { signal }), refetchInterval: 15000 });
}

export function useJobs(phase: string, enabled: boolean, filters: { batch?: string; step?: string } = {}) {
  const params = new URLSearchParams({ accounts: '1' });
  if (phase) params.set('phase', phase);
  if (filters.batch) params.set('batch', filters.batch);
  if (filters.step) params.set('step', filters.step);
  return useQuery({
    queryKey: ['jobs', phase, filters.batch, filters.step],
    queryFn: ({ signal }) => api<{ jobs: Job[]; runtime: Runtime; batch?: { id: string; steps: string[] } }>(`/api/jobs?${params}`, { signal }),
    enabled
  });
}

export function useLogs(enabled: boolean) {
  return useQuery({ queryKey: ['logs'], queryFn: ({ signal }) => api<{ logs: Log[] }>('/api/logs', { signal }), enabled });
}

const sharedKeys = ['accounts', 'account', 'jobs', 'logs', 'overview', 'pools', 'proxies', 'config', 'channels'];
const refreshKeys = {
  account: ['accounts', 'account', 'overview', 'jobs', 'pools', 'channels'],
  accounts: ['accounts', 'account', 'overview', 'jobs', 'pools', 'proxies', 'channels'],
  job: ['jobs', 'overview'],
  jobs: ['jobs', 'overview'],
  log: ['logs']
};

const ConnectionContext = createContext<Connection>('connecting');

export function LiveProvider({ children }: PropsWithChildren) {
  const client = useQueryClient();
  const [connection, setConnection] = useState<Connection>('connecting');
  useEffect(() => {
    const pending = new Map<string, ReturnType<typeof setTimeout>>();
    function refresh(key: string) {
      if (pending.has(key)) return;
      pending.set(key, setTimeout(() => {
        pending.delete(key);
        void client.invalidateQueries({ queryKey: [key] });
      }, 240));
    }
    const dispose = watchEvents(new EventSource('/api/events'), {
      connection: state => {
        setConnection(state);
        if (state === 'connected') sharedKeys.forEach(refresh);
      },
      change: name => refreshKeys[name].forEach(refresh)
    });
    return () => {
      dispose();
      pending.forEach(timer => clearTimeout(timer));
    };
  }, [client]);
  return <ConnectionContext.Provider value={connection}>{children}</ConnectionContext.Provider>;
}

export function useConnection() {
  return useContext(ConnectionContext);
}
