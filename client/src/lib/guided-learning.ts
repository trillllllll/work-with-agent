import { useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.js';
import { isLearningNetworkFailure, learningWrite } from './learning-api.js';
import { isEditorRuntimeActive } from './task-editor-runtime.js';
import { readLearningRecord, writeLearningRecord, removeLearningRecord } from './learning-storage.js';
import type { LearningEditorLease } from './learning-editor-lease.js';
export async function readGuided<T>(scope: string, path: string): Promise<{
  value: T;
  offline: boolean;
}> {
  let value: T;
  try {
    value = await api<T>('/api/v1/learning' + path);
  }
  catch (error) {
    if (!isEditorRuntimeActive(scope) || !isLearningNetworkFailure(error))
      throw error;
    const cached = await readLearningRecord<T>(scope, 'guided-cache', path);
    if (cached === undefined)
      throw error;
    return { value: cached, offline: true };
  }
  if (!isEditorRuntimeActive(scope))
    throw new Error('WORKSPACE_CHANGED');
  await writeLearningRecord(scope, 'guided-cache', path, value).catch(() => { });
  return { value, offline: false };
}
type Operation = {
  path: string;
  body: Record<string, unknown>;
};
/** An interrupted click is replayed with exactly the same payload. Local drafts have their own recovery. */
export function useGuidedOperation(scope: string, key: string, lease: LearningEditorLease, refresh: () => Promise<void>) {
  const [pending, setPending] = useState<Operation | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [load, setLoad] = useState(0);
  const live = useRef(false), lock = useRef(false);
  useEffect(() => {
    let mounted = true;
    live.current = true;
    setReady(false);
    setPending(null);
    readLearningRecord<Operation>(scope, 'guided-operation', key).then(op => {
      if (mounted) {
        setPending(op ?? null);
        setReady(true);
        setError('');
      }
    }).catch(reason => { if (mounted)
      setError(String(reason)); });
    return () => { mounted = false; live.current = false; };
  }, [scope, key, load]);
  async function execute(path: string, body: Record<string, unknown>, retry = false) {
    if (!ready || !lease.owned || lock.current || !isEditorRuntimeActive(scope) || (pending && !retry))
      return false;
    const operation = pending ?? { path, body: { ...body, requestId: crypto.randomUUID() } };
    lock.current = true;
    setBusy(true);
    setError('');
    setPending(operation);
    try {
      await lease.run(async () => {
        await writeLearningRecord(scope, 'guided-operation', key, operation);
        if (!isEditorRuntimeActive(scope))
          throw new Error('WORKSPACE_CHANGED');
        await learningWrite(operation.path, operation.body);
        await removeLearningRecord(scope, 'guided-operation', key, operation);
      });
      if (live.current && isEditorRuntimeActive(scope)) {
        setPending(null);
        await refresh();
      }
      return true;
    }
    catch (reason) {
      if (!live.current || !isEditorRuntimeActive(scope))
        return false;
      if (reason instanceof ApiError && reason.status && reason.status >= 400 && reason.status < 500 && ![401, 408, 425, 429].includes(reason.status)) {
        await removeLearningRecord(scope, 'guided-operation', key, operation);
        setPending(null);
        await refresh();
      }
      setError(reason instanceof Error ? reason.message : String(reason));
      return false;
    }
    finally {
      lock.current = false;
      if (live.current)
        setBusy(false);
    }
  }
  return { pending, ready, busy, error, execute, blocked: !ready || !lease.owned || busy || Boolean(pending),
    retry: () => pending ? execute(pending.path, pending.body, true) : setLoad(n => n + 1) };
}
