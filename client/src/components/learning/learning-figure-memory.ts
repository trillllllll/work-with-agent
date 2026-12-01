import type { FigureViewMemory } from '@/components/ui/figure-viewport.js';
import { FIGURE_MAX_SCALE, type FigureAnchor } from '@/components/ui/figure-view.js';
import { readLearningPreference, writeLearningPreference } from '@/lib/learning-storage.js';

export function learningFigureMemory(scope: string | undefined, mapId: string, revision: number, mode: 'inline' | 'fullscreen'): FigureViewMemory | undefined {
  if (!scope || !mapId || !Number.isSafeInteger(revision) || revision < 1) return;
  const key = JSON.stringify(['figure-viewport', mapId, revision, mode]);
  return {
    read() {
      const record = readLearningPreference<{ version?: unknown; view?: Partial<FigureAnchor> | 'fit' } | null>(scope, key, null);
      if (record?.version !== 1) return null;
      if (record.view === 'fit') return 'fit';
      const { scale, centerX, centerY } = record.view ?? {};
      if (typeof scale !== 'number' || !(scale > 0 && scale <= FIGURE_MAX_SCALE)
        || typeof centerX !== 'number' || !Number.isFinite(centerX) || centerX < 0
        || typeof centerY !== 'number' || !Number.isFinite(centerY) || centerY < 0) return null;
      return { scale, centerX, centerY };
    },
    write(view) { writeLearningPreference(scope, key, { version: 1, view }); },
  };
}
