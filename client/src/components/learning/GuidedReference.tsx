import { useId, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { GuidedUnitView } from '../../../../server/src/domain/guided-learning.js';
import { ApiError } from '@/lib/api.js';
import { learningKey, learningWrite } from '@/lib/learning-api.js';
import { readGuided } from '@/lib/guided-learning.js';
import { isEditorRuntimeActive } from '@/lib/task-editor-runtime.js';
import { Button } from '@/components/ui/button.js';
type Reference = {
  kind: 'note';
  nodeId: string;
} | {
  kind: 'figure';
  figureRevision: number;
  nodeIds: string[];
} | {
  kind: 'history';
  attemptId: string;
  nodeId: string;
};
/** The archive can open underneath a unit. Keep material that could answer the
 * current question folded until the learner chooses to consult it. */
export function GuidedReference({ scope, mapId, reference, children, sourceSessionId }: {
  scope: string;
  mapId: string;
  reference: Reference;
  children: ReactNode;
  sourceSessionId?: string;
}) {
  const { t } = useTranslation('guided');
  const label = useId();
  const current = useQuery({
    queryKey: learningKey(scope, 'guided-current', mapId),
    enabled: Boolean(scope && mapId),
    queryFn: () => readGuided<{
      unit: GuidedUnitView | null;
    }>(scope, '/guided?' + new URLSearchParams({ mapId })),
    retry: false,
  });
  const unit = current.data?.value.unit;
  const relevant = unit && unit.session.id !== sourceSessionId && unit.phase !== 'finished' && unit.phase !== 'feedback' && unit.phase !== 'grading' &&
    (reference.kind === 'figure' ? !reference.nodeIds.length || reference.nodeIds.includes(unit.nodeId) : reference.nodeId === unit.nodeId);
  const resource = reference.kind === 'figure' ? reference.figureRevision : reference.kind === 'note' ? reference.nodeId : reference.attemptId;
  const key = JSON.stringify([scope, unit?.session.id, unit?.item?.draft.activeAttemptId, reference.kind, resource]);
  const [opened, setOpened] = useState('');
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const request = useRef<{
    key: string;
    id: string;
  } | null>(null);
  const lock = useRef(false);
  if (!mapId || !scope || current.error instanceof ApiError && current.error.status === 404)
    return <>{children}</>;
  if (!current.data)
    return <p role="status">{current.error?.message ?? t('loading')} {current.isError && <Button variant="outline" onClick={() => void current.refetch()}>{t('retry')}</Button>}</p>;
  if (!relevant || opened === key)
    return <>{children}</>;
  async function open() {
    if (!unit || lock.current || !isEditorRuntimeActive(scope))
      return;
    lock.current = true;
    setBusy(true);
    setError('');
    if (request.current?.key !== key)
      request.current = { key, id: crypto.randomUUID() };
    try {
      const fields = reference.kind === 'figure' ? { figureRevision: reference.figureRevision } : reference.kind === 'history' ? { attemptId: reference.attemptId } : { nodeId: reference.nodeId };
      await learningWrite('/guided/exposures', { requestId: request.current.id, mapId, sessionId: unit.session.id, kind: reference.kind, ...fields });
      if (isEditorRuntimeActive(scope))
        setOpened(key);
    }
    catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return <div className="space-y-2 rounded-lg border p-3">
  <p id={label} className="text-sm">{t('referenceFolded')}</p>
  <Button variant="outline" aria-describedby={label} disabled={busy} onClick={() => void open()}>{t('openReference')}</Button>
  {error && <p role="alert">{error}</p>}
  </div>;
}
