import type { TaskPriority } from './api.js';
import { t } from '../i18n/index.js';

const quadrantOrder: TaskPriority[] = ['high', 'medium', 'low', 'none'];

export const quadrantDefinitions: Array<{ id: TaskPriority; readonly title: string; readonly description: string }> = quadrantOrder.map((id) => ({
  id,
  get title() { return t(`plan:quadrant.${id}.title`); },
  get description() { return t(`plan:quadrant.${id}.description`); },
}));

export function quadrantForPriority(priority: TaskPriority) {
  return quadrantDefinitions.find((quadrant) => quadrant.id === priority)!;
}
