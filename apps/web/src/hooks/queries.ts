import { useQuery } from '@tanstack/react-query';
import { api } from '../lib/api';
import type { Credential, MediaAsset, PromptTemplate, SettingsResponse } from '../lib/types';

export function useSettings() {
  return useQuery({ queryKey: ['settings'], queryFn: () => api.get<SettingsResponse>('/settings'), staleTime: 30_000 });
}

export function useCredentials(provider?: string) {
  return useQuery({
    queryKey: ['credentials', provider ?? 'all'],
    queryFn: () => api.get<{ items: Credential[] }>('/credentials', provider ? { provider } : undefined).then((r) => r.items),
  });
}

export function usePromptTemplates() {
  return useQuery({
    queryKey: ['prompts', 'all'],
    queryFn: () => api.get<{ items: PromptTemplate[] }>('/prompts', { pageSize: 100 }).then((r) => r.items),
  });
}

export function useMediaAssets(kind?: string) {
  return useQuery({
    queryKey: ['media', kind ?? 'all'],
    queryFn: () => api.get<{ items: MediaAsset[] }>('/media', kind ? { kind } : undefined).then((r) => r.items),
  });
}
