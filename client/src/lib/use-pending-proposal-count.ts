import { useQuery } from '@tanstack/react-query';
import { api } from './api.js';

/** All pending proposals, regardless of kind. Kept for callers that need the full total. */
export function usePendingProposalCount() {
  return useQuery({
    queryKey: ['proposals', 'count'],
    queryFn: () => api<{ pending: number }>('/api/v1/proposals/count'),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}

/**
 * Pending memory-only proposals, the count shown on the regular 待确认 entry.
 * `otherPending` counts task, skill, other and mixed proposals that stay reviewable elsewhere.
 */
export function usePendingMemoryProposalCount() {
  return useQuery({
    queryKey: ['proposals', 'count', 'memory'],
    queryFn: () => api<{ pending: number; otherPending: number }>('/api/v1/proposals/count?scope=memory'),
    staleTime: 30_000,
    refetchOnWindowFocus: true,
  });
}
