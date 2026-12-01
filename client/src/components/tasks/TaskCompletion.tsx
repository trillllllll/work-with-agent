import { useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Checkbox } from '@/components/ui/checkbox.js';
import type { Task } from '@/lib/api.js';

export function clickedTaskBody({ target, currentTarget }: MouseEvent<HTMLElement>) {
  return target instanceof Element && currentTarget.contains(target)
    && !target.closest('button, a, select, label, input, textarea, [role="menu"], [role^="menuitem"], [role="combobox"], [role="listbox"], [role="option"]');
}

function stopDrag(event: { stopPropagation(): void }) { event.stopPropagation(); }

type Props = {
  task: Task;
  disabled?: boolean;
  className: string;
  onToggle: (task: Task) => Promise<unknown>;
};

export function TaskCompletion({ task, disabled, className, onToggle }: Props) {
  const { t } = useTranslation('tasks');
  const [pending, setPending] = useState(false);
  const done = task.status === 'done';
  const label = t(done ? 'shared.reopenTask' : 'shared.completeTask', { title: task.title });
  const toggle = async () => {
    if (disabled || pending) return;
    setPending(true);
    try { await onToggle(task); }
    catch { /* The task write layer reports the error and retains the saved status. */ }
    finally { setPending(false); }
  };

  return <label className={className} title={label} onClick={stopDrag}
    onPointerDown={stopDrag} onMouseDown={stopDrag} onTouchStart={stopDrag}>
    <Checkbox shape="round" className="task-checkbox size-[18px] shrink-0 accent-primary"
      aria-label={label} checked={done} disabled={disabled || pending} onChange={toggle} />
  </label>;
}
