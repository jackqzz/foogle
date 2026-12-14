import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { SystemUser } from './session';

export type ChannelStats = {
  accounts: number;
  today: number;
  total: number;
  lastAt: number;
};

export type Channel = SystemUser & ChannelStats & { role: 'channel' };

export type ChannelsResponse = {
  overview: { channels: number; today: number; total: number; activeToday: number; accounts: number; unbound: number };
  channels: Channel[];
};

export type ScanRange = { from: string; to: string };
export type ChannelScans = ScanRange & {
  today: string;
  tz: string;
  total: number;
  days: { day: string; total: number; byChannel: { id: string; email: string; count: number }[] }[];
};

export function useChannels(enabled = true) {
  return useQuery({
    queryKey: ['channels'],
    queryFn: ({ signal }) => api<ChannelsResponse>('/api/channels', { signal }),
    enabled,
  });
}

export function useChannelScans({ from, to }: ScanRange, enabled: boolean) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to) params.set('to', to);
  return useQuery({
    queryKey: ['channel-scans', from, to],
    queryFn: ({ signal }) => api<ChannelScans>('/api/channels/scans' + (params.size ? '?' + params : ''), { signal }),
    enabled,
  });
}
