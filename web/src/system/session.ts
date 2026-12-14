import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import type { ChannelStats } from './channels';

export type UserRole = 'super' | 'admin' | 'channel';

export type SystemUser = {
  id: string;
  email: string;
  role: UserRole;
  roleLabel: string;
  disabled: boolean;
  createdAt: number;
  updatedAt: number;
  createdBy: string;
  lastLoginAt: number;
};

export type SessionCaps = {
  console: boolean;
  scan: boolean;
  usersRead: boolean;
  usersCreateSuper: boolean;
  usersCreateAdmin: boolean;
  usersCreateChannel: boolean;
  usersRoleChange: boolean;
  usersDelete: boolean;
  usersPasswordChange: boolean;
  accountsImport: boolean;
};

export type Session = { ok: true } & (
  { user: SystemUser; caps: SessionCaps } | { user: null; caps?: never }
);

export function useSession() {
  return useQuery({
    queryKey: ['session'],
    queryFn: ({ signal }) => api<Session>('/api/auth/me', { signal }),
    staleTime: 30_000,
  });
}

export type RoleOption = { id: UserRole; label: string };
export type UserRow = SystemUser & Partial<ChannelStats>;
type UsersResponse = { users: UserRow[]; roles: RoleOption[] };

export function useUsers(enabled: boolean) {
  return useQuery({
    queryKey: ['users'],
    queryFn: ({ signal }) => api<UsersResponse>('/api/users', { signal }),
    enabled,
  });
}
