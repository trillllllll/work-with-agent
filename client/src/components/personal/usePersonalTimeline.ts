import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { t } from '@/i18n/index.js';
import { api, ApiError } from '@/lib/api.js';
import { activeStates, activityReadPlan, collectActiveSeqs, newerTurn, personalPath, turnState, type TimelinePage, type Turn } from './personal-contract.js';

type Projection = { line: string; rows: Map<number, Turn>; unavailable: Set<number> };

export function usePersonalTimeline(scope: string, cursor: string, focusSeq: number | undefined, savedLine?: string) {
  const queryClient = useQueryClient();
  const latestKey = ['personal', scope, 'timeline'];
  const [projection, setProjection] = useState<Projection>();
  const tracked = useRef<{ line: string; seqs: Set<number> } | undefined>(undefined);
  const merge = useCallback((line: string, rows: Turn[], unavailable: number[] = [], pointRead = false) => {
    if (!rows.length && !unavailable.length) return;
    setProjection((current) => {
      const sameLine = current?.line === line;
      const known = new Map(sameLine ? current.rows : undefined);
      const hidden = new Set(sameLine ? current.unavailable : undefined);
      for (const row of rows) {
        if (hidden.has(row.seq) && !pointRead) continue;
        known.set(row.seq, newerTurn(known.get(row.seq), row));
        hidden.delete(row.seq);
      }
      for (const seq of unavailable) {
        known.delete(seq);
        hidden.add(seq);
      }
      return { line, rows: known, unavailable: hidden };
    });
  }, []);
  const readPage = async (path: string, line?: string, signal?: AbortSignal) => {
    const page = await api<TimelinePage>(path, { cache: 'no-store', signal });
    if (line && page.timelineId !== line) throw new ApiError(t('chat:personal.stateChanged'), 'SCOPE_CHANGED', 409);
    return page;
  };
  const latest = useQuery({
    queryKey: latestKey,
    networkMode: 'always',
    gcTime: 0,
    queryFn: ({ signal }) => readPage('/api/personal', undefined, signal),
    refetchInterval: (q) => q.state.data?.activeSeqs?.length ||
      q.state.data?.rows.some((row) => activeStates.has(turnState(row))) ? 500 : 3500,
  });
  const line = latest.data?.timelineId ?? savedLine;
  const v2 = latest.data?.contractVersion === 2;
  const history = useQuery({
    queryKey: ['personal', scope, line, 'history', cursor],
    enabled: !!line && !!cursor,
    networkMode: 'always',
    gcTime: 0,
    queryFn: ({ signal }) => readPage(personalPath('', line!, new URLSearchParams(cursor)), line, signal),
    refetchInterval: 3500,
  });
  useEffect(() => {
    if (latest.data?.contractVersion !== 2) return;
    const { timelineId, rows, activeSeqs } = latest.data;
    if (tracked.current?.line !== timelineId) tracked.current = { line: timelineId, seqs: new Set() };
    for (const seq of activeSeqs ?? []) tracked.current.seqs.add(seq);
    merge(timelineId, rows);
  }, [latest.data, merge]);
  useEffect(() => {
    if (v2 && history.data) merge(history.data.timelineId, history.data.rows);
  }, [v2, history.data, merge]);

  const loadTurn = (line: string, seq: number, signal?: AbortSignal) =>
    api<Turn>(personalPath('/turns/' + seq, line), { cache: 'no-store', signal });
  const pointRead = async (line: string, seq: number, signal?: AbortSignal) => {
    try {
      const row = await loadTurn(line, seq, signal);
      if (row.seq !== seq) throw new ApiError(t('chat:personal.stateChanged'), 'PERSONAL_STATE_CHANGED', 409);
      return { row, unavailable: false };
    } catch (error) {
      if (error instanceof ApiError && [403, 404].includes(error.status ?? 0)) return { unavailable: true };
      throw error;
    }
  };
  const focused = useQuery({
    queryKey: ['personal', scope, line, 'turn', focusSeq],
    enabled: v2 && !!line && focusSeq !== undefined,
    networkMode: 'always',
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = await pointRead(line!, focusSeq!, signal);
      if (!signal.aborted) merge(line!, result.row ? [result.row] : [], result.unavailable ? [focusSeq!] : [], true);
      return result;
    },
    refetchInterval: 1500,
    retry: false,
  });
  const activity = useQuery({
    queryKey: ['personal', scope, line, 'activity'],
    enabled: v2 && !!line,
    networkMode: 'always',
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const current = latest.data!;
      const seqs = await collectActiveSeqs(current, (before) => readPage(
        personalPath('', current.timelineId, new URLSearchParams({ activeBefore: String(before) })), current.timelineId, signal,
      ));
      // A row that left the index may have finished outside the current history page.
      if (signal.aborted) return [];
      if (tracked.current?.line !== current.timelineId) tracked.current = { line: current.timelineId, seqs: new Set() };
      const observed = tracked.current.seqs;
      const { tracked: nextTracked, pointReads: missing } = activityReadPlan(current.rows, seqs, observed);
      for (const seq of nextTracked) observed.add(seq);
      for (let start = 0; start < missing.length; start += 8) {
        const batch = missing.slice(start, start + 8);
        const results = await Promise.allSettled(batch.map((seq) => pointRead(current.timelineId, seq, signal)));
        if (signal.aborted) return [];
        const rows: Turn[] = [];
        const unavailable: number[] = [];
        results.forEach((result, index) => {
          if (result.status !== 'fulfilled') return;
          const seq = batch[index];
          const { row, unavailable: hidden } = result.value;
          if (row) rows.push(row);
          if (hidden) unavailable.push(seq);
          if (hidden || row && !activeStates.has(turnState(row))) observed.delete(seq);
        });
        merge(current.timelineId, rows, unavailable, true);
      }
      return [...seqs].sort((a, b) => b - a);
    },
    refetchInterval: 1500,
    retry: false,
  });

  const acceptTurn = async (line: string, row: Turn) => {
    await queryClient.cancelQueries({ queryKey: latestKey, exact: true });
    merge(line, [row]);
    queryClient.setQueryData<TimelinePage>(latestKey, (page) => {
      if (!page || page.timelineId !== line || page.rows.some((item) => item.seq === row.seq)) return page;
      return { ...page, rows: [...page.rows, row].sort((a, b) => a.seq - b.seq) };
    });
  };
  const refreshTurn = async (seq: number) => {
    if (!line || !v2) return;
    const result = await pointRead(line, seq);
    merge(line, result.row ? [result.row] : [], result.unavailable ? [seq] : [], true);
  };
  const displayed = (row: Turn) => {
    if (!v2 || projection?.line !== line) return row;
    if (!projection || projection.unavailable.has(row.seq)) return undefined;
    return newerTurn(row, projection.rows.get(row.seq) ?? row);
  };
  const rowAt = (seq: number) => projection?.line === line ? projection?.rows.get(seq) : undefined;
  const unavailable = (seq: number) => projection?.line === line && !!projection?.unavailable.has(seq);
  return { latest, history, focused, activity, line, v2, merge, acceptTurn, displayed, rowAt, unavailable, refreshTurn };
}
