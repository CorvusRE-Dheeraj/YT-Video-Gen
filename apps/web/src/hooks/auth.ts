import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Role } from '@studio/shared';
import { api } from '../lib/api';
import { BACKEND_CONFIGURED } from '../lib/config';
import type { User } from '../lib/types';

export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async () => {
      try {
        return (await api.get<{ user: User }>('/auth/me')).user;
      } catch (err) {
        if ((err as { status?: number }).status === 401) return null;
        throw err;
      }
    },
    staleTime: 60_000,
    retry: false,
    // A static build without an API URL has nobody to ask: show the sign-in page with guidance.
    enabled: BACKEND_CONFIGURED,
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post('/auth/logout'),
    onSettled: () => {
      qc.clear();
      qc.setQueryData(['me'], null);
    },
  });
}

const RANK: Record<Role, number> = { VIEWER: 0, EDITOR: 1, ADMIN: 2 };

/** True when the signed-in user has at least the given role. */
export function useCan(min: Role): boolean {
  const { data } = useMe();
  return Boolean(data && RANK[data.role] >= RANK[min]);
}
