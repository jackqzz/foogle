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

export function useChannels(enabled = true) {
  return useQuery({
    queryKey: ['channels'],
    queryFn: ({ signal }) => api<ChannelsResponse>('/api/channels', { signal }),
    enabled,
  });
}
