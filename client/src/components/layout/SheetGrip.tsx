import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button.js';
import type { TaskSheetSnap } from '@/lib/task-sheet-motion.js';

/** Bottom-sheet drag handle: tap toggles 3/4 ↔ full, and it starts the drag gestures of TaskSheetMotion. */
export function SheetGrip({ snap, onToggle }: { snap: TaskSheetSnap; onToggle: () => void }) {
  const { t } = useTranslation('app');
  return <Button variant="plain" size="bare" type="button" data-task-sheet-drag className="dovun-sheet-grip" aria-expanded={snap === 'full'} aria-label={t(snap === 'full' ? 'workRail.collapseSheet' : 'workRail.expandSheet')} title={t(snap === 'full' ? 'workRail.collapseSheet' : 'workRail.expandSheet')} onClick={onToggle}><span aria-hidden="true" /></Button>;
}
