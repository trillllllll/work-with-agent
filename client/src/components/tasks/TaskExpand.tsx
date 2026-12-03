import { TagChip } from '@/components/ui/tag-chip.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { askAssistant, usePageContext } from '@/lib/assistant-context.js';
import { createContext, forwardRef, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { BodyText } from '@/components/shared/BodyText.js';
import { intlLocale, t as translate } from '../../i18n/index.js';
import { createPortal } from 'react-dom';
import { AlertTriangle, Bell, CalendarDays, ChevronRight, Clock, FileText, Flag, FolderKanban, FolderOpen, Hash, Layers3, Repeat, Timer, X } from 'lucide-react';
import { api, ApiError, priorities, type Status, type Tag, type Task, type TaskPriority, type Topic } from '@/lib/api.js';
import { isCompositionKey, sameField, taskDraft, queryKeys, type TaskDraft } from '@/lib/todo.js';
import { scheduleLabel } from '@/lib/schedule.js';
import { recurrenceLabel, recurrencePresets } from '@/lib/recurrence.js';
import { reminderLabel, reminderPresets } from '@/lib/reminder.js';
import { ScheduleFields, scheduleError, type ScheduleValue } from './ScheduleFields.js';
import { keepSchedulePickerOpen } from './SchedulePickers.js';
import { useTask, useTodoActions } from '@/hooks/useTodo.js';
import { useFocus } from '@/components/focus/FocusProvider.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import type { SaveStatus, TaskDetailHandle, TaskTextDraftV1, TextField } from '@/lib/task-editor-types.js';
export type { TaskDetailHandle };
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { Textarea } from '@/components/ui/textarea.js';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.js';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { TaskActivityDialog } from './TaskActivityDialog.js';
import { TaskMenu, type TaskActionProps } from './TaskActionsMenu.js';
import { OrchestrationButton } from '@/components/orchestration/OrchestrationPanel.js';
import { AiHistoryDialog } from '@/components/orchestration/AiHistoryDialog.js';
import { placeDescriptionCaret, readDescriptionCaret } from './DescriptionEditor.js';
import { TaskMaterials } from '@/components/library/TaskMaterials.js';
import { TaskDescription } from './TaskDescription.js';
import { SubtasksSection } from './TaskSubtasks.js';
import { saveStatusLabel, SaveStatusRow } from './task-save-status.js';
import { decideQueuedLeave, editingAfterSuccessfulSave, isMetaDirty, metaFields, type MetaDraft, type MetaEditing } from './task-leave.js';
import { cn } from '@/lib/utils.js';
import { PanelNav } from '@/components/ui/panel-header.js';

// 非文字字段仍走本地草稿；title/description 由应用级协调器负责。
type Editing = MetaEditing;

const fieldKeys = new Set(['title', 'description', 'status', 'priority', 'dueDate', 'estimatedMinutes', 'scheduledStart', 'scheduledEnd', 'resultSummary', 'recurrenceRule', 'topicId', 'parentId', 'tagIds']);
function fieldLabel(field: string) {
  return fieldKeys.has(field) ? translate(`tasks:taskExpand.fields.${field}`) : field;
}
const flagTone: Record<TaskPriority, string> = { none: 'text-muted-foreground', low: 'text-brand-link', medium: 'text-warning', high: 'text-destructive' };

function metaOf(task: Task): MetaDraft {
  const draft = taskDraft(task);
  return Object.fromEntries(metaFields.map((field) => [field, draft[field]])) as MetaDraft;
}

function inEditor(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest('[data-task-editor]'));
}

type EditContext = {
  draft: TaskDraft;
  base: TaskDraft;
  readonly: boolean;
  tags: Tag[];
  topics: Topic[];
  conflicts: string[];
  acknowledge: boolean;
  setAcknowledge: (value: boolean) => void;
  updateText: (patch: Partial<Pick<TaskDraft, 'title' | 'description'>>) => void;
  onTitleKeyDown: (event: KeyboardEvent<HTMLTextAreaElement>) => void;
  taskId: string;
  task: Task;
  openDescription: MutableRefObject<() => void>;
  onComposeStart: () => void;
  onComposeEnd: () => void;
  textStatus: SaveStatus;
  textRecord: TaskTextDraftV1 | null;
  /** 已按可信文字或本地草稿建立记录；为 false 时标题/正文不接受输入。 */
  textReady: boolean;
  resolveKeepMine: () => void;
  resolveKeepRemote: () => void;
  setStatus: (status: Status) => void;
  setPriority: (priority: TaskPriority) => void;
  setSchedule: (schedule: ScheduleValue, task: Task) => Promise<boolean>;
  setEstimate: (estimatedMinutes: number | null, task: Task) => Promise<boolean>;
  setRecurrence: (recurrenceRule: string, task: Task) => Promise<boolean>;
  setReminder: (reminderMinutesBefore: number | null, task: Task) => Promise<boolean>;
  setTopic: (topicId: string | null) => void;
  toggleTag: (id: string, checked: boolean) => void;
  resetDraft: () => void;
  requestClose: () => void;
  saveText: () => Promise<boolean>;
  openLinkedTask: (taskId: string) => Promise<void>;
  toggleSubtask: (task: Task) => Promise<unknown>;
  createSubtask: (input: { title: string; topicId: string | null; parentId: string | null }) => Promise<unknown>;
  openSubtask: (id: string) => void;
  openTask: (id: string) => void;
};
const EditContext = createContext<EditContext | null>(null);
export function useEdit() {
  const value = useContext(EditContext);
  if (!value) throw new Error(translate('tasks:taskExpand.notReady'));
  return value;
}

type Props = {
  id: string;
  fallback: Task;
  /** fallback 是真实任务文字；false 表示只有 id 的占位对象，不能拿它建立文字草稿。 */
  fallbackKnown?: boolean;
  tags: Tag[];
  topics: Topic[];
  readonly?: boolean;
  onSave: (task: Task, patch: Partial<TaskDraft>) => Promise<Task | undefined>;
  onClose: () => void;
  onDirtyChange?: (dirty: boolean) => void;
  onToggleTask?: (task: Task) => Promise<unknown>;
  onCreateTask?: (input: { title: string; topicId: string | null; parentId: string | null }) => Promise<unknown>;
  onOpenTask?: (id: string) => void;
  children: ReactNode;
};

export const TaskExpand = forwardRef<TaskDetailHandle, Props>(function TaskExpand({ id, fallback, fallbackKnown = true, tags, topics, readonly = false, onSave, onClose, onDirtyChange, onToggleTask, onCreateTask, onOpenTask, children }, ref) {
  useTranslation('tasks');
  const query = useTask(id);
  const coordinator = useEditorRuntime()?.coordinator ?? null;
  const [editing, setEditing] = useState<Editing | null>(null);
  const [saving, setSaving] = useState(false);
  const [leaveAction, setLeaveAction] = useState<(() => void) | null>(null);
  const [acknowledgeConflict, setAcknowledgeConflict] = useState(false);
  const [textRecord, setTextRecord] = useState<TaskTextDraftV1 | null>(null);
  const [textStatus, setTextStatus] = useState<SaveStatus>('clean');
  const [staleBranches, setStaleBranches] = useState<TaskTextDraftV1[]>([]);
  const seeded = useRef(false);
  const openDescription = useRef<() => void>(() => {});
  const savingCount = useRef(0);
  const saveWaiters = useRef<Array<() => void>>([]);
  const savedVersions = useRef(new Map<number, number>());
  const pending = useRef<(() => void) | null>(null);
  const leaveSaveFailed = useRef(false);
  const editingRef = useRef(editing);
  const taskRef = useRef(query.data ?? fallback);
  const onSaveRef = useRef(onSave);
  const onCloseRef = useRef(onClose);
  const textRecordRef = useRef<TaskTextDraftV1 | null>(null);
  const textDirtyRef = useRef(false);
  editingRef.current = editing;
  taskRef.current = query.data ?? fallback;
  onSaveRef.current = onSave;
  onCloseRef.current = onClose;
  textRecordRef.current = textRecord;

  // 可信文字：任务查询/列表任务已经到达，并且协调器已按它或本地草稿建好记录。
  // 记录建立前，标题和正文的另一字段还是未知；此时不接受输入，避免把空占位拼进完整文本。
  const trustedTask = query.data ?? (fallbackKnown ? fallback : null);
  const restoredDraft = textRecord && (textRecord.draft.title.trim().length > 0 || textRecord.draft.description.length > 0);
  const textReadyNow = Boolean(trustedTask ? textRecord : restoredDraft);
  const textReadyRef = useRef(false);
  // 一旦可编辑就保持：用户可能主动清空标题或正文，不能中途把编辑器换回加载态。
  if (textReadyNow) textReadyRef.current = true;
  const textReady = textReadyRef.current;

  // ---------- 协调器：打开分支、订阅状态、接收外部更新 ----------

  useEffect(() => {
    if (!coordinator) return;
    // 只有拿到真实任务文字（列表里的任务或单项查询结果）才建立文字草稿。
    // 规划页等入口只有 taskId：先等查询返回，不能把空占位任务当作真实基线。
    const task = query.data ?? (fallbackKnown ? fallback : null);
    const base = task ? { revision: task.revision ?? 1, title: task.title, description: task.description ?? '' } : null;
    void coordinator.openTask(id, base)
      .then((result) => { if (result.staleBranches.length) setStaleBranches(result.staleBranches); })
      .catch(() => {});
    const unsubscribe = coordinator.subscribe(id, (event) => {
      setTextRecord(event.record);
      setTextStatus(event.status);
      textDirtyRef.current = event.status !== 'clean';
    });
    return unsubscribe;
  }, [coordinator, id, query.data, fallbackKnown]);

  const currentText = useCallback((patch: Partial<Pick<TaskDraft, 'title' | 'description'>>) => {
    // 订阅发来的是快照，比最新编辑晚一帧；下一次编辑必须基于协调器里的活记录合并。
    const record = coordinator?.getRecord(id) ?? textRecordRef.current;
    const base = record?.draft ?? { title: taskRef.current.title, description: taskRef.current.description ?? '' };
    return { title: patch.title ?? base.title, description: patch.description ?? base.description };
  }, [coordinator, id]);

  const updateText = (patch: Partial<Pick<TaskDraft, 'title' | 'description'>>) => {
    // 可信文字还没到时不接收输入：另一字段此时是空占位，拼出来的完整文本会清空它。
    if (!textReadyRef.current) return;
    setAcknowledgeConflict(false);
    coordinator?.onUserEdit(id, currentText(patch));
  };
  const onComposeStart = () => coordinator?.setComposing(id, true);
  const onComposeEnd = () => coordinator?.setComposing(id, false);

  // ---------- 非文字字段本地草稿 ----------

  useEffect(() => {
    if (query.data || seeded.current) return;
    seeded.current = true;
    const incoming = metaOf(fallback);
    setEditing({ base: incoming, draft: incoming, conflicts: [] });
  }, [query.data, fallback]);

  useEffect(() => {
    if (!query.data) return;
    const incoming = metaOf(query.data);
    setEditing((current) => {
      if (!current) return { base: incoming, draft: incoming, conflicts: [] };
      const next = { ...current.draft };
      const conflicts = [...current.conflicts];
      for (const field of metaFields) {
        if (sameField(current.base[field], current.draft[field])) Object.assign(next, { [field]: incoming[field] });
        else if (!sameField(current.base[field], incoming[field]) && !sameField(current.draft[field], incoming[field]) && !conflicts.includes(field)) conflicts.push(field);
      }
      return { base: incoming, draft: next, conflicts };
    });
    // 同一查询刷新也是协调器的外部更新通道。
    coordinator?.externalUpdate(id, { revision: query.data.revision ?? 1, title: query.data.title, description: query.data.description ?? '' });
  }, [query.data, coordinator, id]);

  const metaDirty = isMetaDirty(editing);
  const dirty = metaDirty || textDirtyRef.current;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  const runSave = async (patch: Partial<TaskDraft>, current = taskRef.current) => {
    if (!current || !Object.keys(patch).length) return undefined;
    savingCount.current += 1;
    setSaving(true);
    let failed = false;
    try {
      // An open popover keeps its original version. Advance only through writes
      // completed by this editor; an external refresh never supplies a version.
      let revision = current.revision;
      while (revision !== undefined && savedVersions.current.has(revision)) revision = savedVersions.current.get(revision)!;
      const result = await onSaveRef.current({ ...current, revision }, patch);
      if (result) {
        if (revision !== undefined && result.revision !== undefined && result.revision > revision) savedVersions.current.set(revision, result.revision);
        const incoming = metaOf(result);
        setEditing((currentEdit) => editingAfterSuccessfulSave(currentEdit, incoming));
      } else failed = true;
      return result;
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      savingCount.current -= 1;
      if (!savingCount.current) {
        setSaving(false);
        const waiters = saveWaiters.current;
        saveWaiters.current = [];
        waiters.forEach((resolve) => resolve());
      }
      // 没有排队的离开时不要把失败留到下一次。还有别的保存时先记住，等最后一次提交后再判断。
      if (!pending.current) leaveSaveFailed.current = false;
      else if (failed) leaveSaveFailed.current = true;
    }
  };
  const idle = () => {
    if (!savingCount.current) return Promise.resolve();
    return new Promise<void>((resolve) => { saveWaiters.current.push(resolve); });
  };
  const flushMeta = async () => {
    const current = editingRef.current;
    if (!current || readonly) return;
    if (current.conflicts.length && !acknowledgeConflict) return;
    const patch: Partial<TaskDraft> = {};
    for (const field of metaFields) if (!sameField(current.base[field], current.draft[field])) Object.assign(patch, { [field]: current.draft[field] });
    if (!Object.keys(patch).length) return;
    try { await runSave(patch); }
    catch { /* The shared mutation already reports the failure and the draft stays. */ }
  };

  const ensureSaved = async () => {
    await flushMeta();
    await idle();
    if (!coordinator) return true;
    return coordinator.ensureSaved(id);
  };
  const prepareLeave = async () => {
    await idle();
    if (!coordinator) return true;
    return coordinator.prepareLeave(id);
  };
  const finishPending = () => {
    // 必须等 setEditing 提交后再看元数据。finally 里读的是渲染前的草稿，会把已经保存成功的标签当成未保存，
    // 弹窗也不会在下一帧 meta 变干净后关掉。正文沿用 prepareLeave：revision 被标签保存抬高后，落盘前的
    // local-pending 不是未保存的编辑。
    const decision = decideQueuedLeave({
      hasPending: pending.current !== null,
      savingCount: savingCount.current,
      dirty: isMetaDirty(editingRef.current),
      saveFailed: leaveSaveFailed.current,
    });
    if (decision === 'wait') return;
    const next = pending.current;
    pending.current = null;
    leaveSaveFailed.current = false;
    if (!next) return;
    if (decision === 'confirm') setLeaveAction(() => next);
    else void prepareLeave().then((safe) => { if (safe) next(); else setLeaveAction(() => next); });
  };
  useLayoutEffect(() => { finishPending(); }, [editing, dirty, saving]);
  const requestTransition = (action: () => void) => {
    if (savingCount.current) { pending.current = action; return; }
    if (metaDirty) { setLeaveAction(() => action); return; }
    void prepareLeave().then((safe) => { if (safe) action(); else setLeaveAction(() => action); });
  };
  const transitionRef = useRef(requestTransition);
  const ensureRef = useRef(ensureSaved);
  transitionRef.current = requestTransition;
  ensureRef.current = ensureSaved;
  useImperativeHandle(ref, () => ({
    requestTransition: (action: () => void) => transitionRef.current(action),
    ensureSaved: () => ensureRef.current(),
    prepareLeave: () => prepareLeave(),
  }), []);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('[data-task-editor]')) return;
      if (target.closest('[data-radix-popper-content-wrapper]')) return;
      event.preventDefault();
      transitionRef.current(onCloseRef.current);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  const resetDraft = () => {
    const latest = metaOf(taskRef.current);
    setEditing({ base: latest, draft: latest, conflicts: [] });
    setAcknowledgeConflict(false);
    coordinator?.resolveConflictsKeepRemote(id);
  };

  const applyImmediate = async (patch: Partial<TaskDraft>, currentTask = taskRef.current) => {
    if (readonly) return false;
    setEditing((current) => current ? { ...current, draft: { ...current.draft, ...patch } } : current);
    try {
      const result = await runSave(patch, currentTask);
      if (!result) {
        setEditing((current) => {
          if (!current) return current;
          const reverted = { ...current.draft };
          for (const key of Object.keys(patch) as (keyof TaskDraft)[]) Object.assign(reverted, { [key]: current.base[key as keyof MetaDraft] });
          return { ...current, draft: reverted };
        });
        return false;
      }
      return true;
    } catch {
      setEditing((current) => {
        if (!current) return current;
        const reverted = { ...current.draft };
        for (const key of Object.keys(patch) as (keyof TaskDraft)[]) Object.assign(reverted, { [key]: current.base[key as keyof MetaDraft] });
        return { ...current, draft: reverted };
      });
      return false;
    }
  };

  const textDraft = textRecord?.draft ?? { title: taskRef.current.title, description: taskRef.current.description ?? '' };
  const textBase = textRecord?.base ?? { revision: taskRef.current.revision ?? 1, ...textDraft };
  const fullDraft: TaskDraft = { ...editing?.draft, ...textDraft } as TaskDraft;
  const fullBase: TaskDraft = { ...editing?.base, title: textBase.title, description: textBase.description } as TaskDraft;
  const textConflicts = textRecord?.conflicts ?? {};
  const value: EditContext = {
    draft: fullDraft, base: fullBase, readonly, tags, topics, conflicts: [...(editing?.conflicts ?? []), ...Object.keys(textConflicts)], acknowledge: acknowledgeConflict, setAcknowledge: setAcknowledgeConflict,
    updateText, onComposeStart, onComposeEnd, onTitleKeyDown: (event) => {
      if (event.key !== 'Enter' || isCompositionKey(event.nativeEvent)) return;
      event.preventDefault();
      const title = event.currentTarget;
      openDescription.current();
      requestAnimationFrame(() => { if (document.activeElement?.getAttribute('aria-label') !== translate('tasks:descriptionEditor.detailsLabel')) title.blur(); });
    },
    taskId: id,
    task: taskRef.current,
    openDescription,
    textStatus, textRecord,
    textReady,
    resolveKeepMine: () => coordinator?.resolveConflictsKeepMine(id),
    resolveKeepRemote: () => coordinator?.resolveConflictsKeepRemote(id),
    setStatus: (status) => { void applyImmediate({ status }); },
    setPriority: (priority) => { void applyImmediate({ priority }); },
    setSchedule: (schedule, task) => applyImmediate(schedule, task),
    setEstimate: (estimatedMinutes, task) => applyImmediate({ estimatedMinutes }, task),
    setRecurrence: (recurrenceRule, task) => applyImmediate({ recurrenceRule }, task),
    setReminder: (reminderMinutesBefore, task) => applyImmediate({ reminderMinutesBefore }, task),
    setTopic: (topicId) => { void applyImmediate({ topicId }); },
    toggleTag: (tagId, checked) => {
      const current = editingRef.current?.draft.tagIds ?? [];
      void applyImmediate({ tagIds: checked ? [...current, tagId] : current.filter((item) => item !== tagId) });
    },
    resetDraft,
    requestClose: () => requestTransition(onCloseRef.current),
    saveText: () => ensureSaved(),
    openLinkedTask: async (nextId: string) => {
      if (!nextId || nextId === id) return;
      const saved = await ensureSaved();
      if (!saved) return;
      onOpenTask?.(nextId);
    },
    toggleSubtask: onToggleTask ?? (async () => {}),
    createSubtask: onCreateTask ?? (async () => {}),
    openSubtask: onOpenTask ?? (() => {}),
    openTask: onOpenTask ?? (() => {}),
  };

  const blocked = Boolean(editing?.conflicts.length && !acknowledgeConflict) || !fullDraft.title.trim();
  const leaveDialog = leaveAction && <Dialog open onOpenChange={(open) => { if (!open) setLeaveAction(null); }}><DialogContent surface="glass"><DialogHeader><DialogTitle>{translate('tasks:taskExpand.saveChangesTitle')}</DialogTitle><DialogDescription>{translate('tasks:taskExpand.saveChangesDescription')}</DialogDescription></DialogHeader><div className="flex flex-wrap justify-end gap-2"><Button variant="outline" onClick={() => setLeaveAction(null)}>{translate('tasks:taskExpand.keepEditing')}</Button><Button variant="outline" onClick={() => { const action = leaveAction; resetDraft(); setLeaveAction(null); action(); }}>{translate('tasks:taskExpand.discard')}</Button><Button disabled={saving || blocked} onClick={() => { void flushMeta().then(() => prepareLeave()).then((safe) => { if (!safe) return; const action = leaveAction; setLeaveAction(null); action?.(); }); }}>{translate('tasks:taskExpand.saveAndContinue')}</Button></div></DialogContent></Dialog>;

  return <EditContext.Provider value={value}>{children}
    {staleBranches.length > 1 && <StaleBranchDialog taskId={id} branches={staleBranches} onResolved={() => setStaleBranches([])} />}
    {leaveDialog}
    {saving && <p className="sr-only" role="status">{translate('tasks:taskExpand.savingStatus')}</p>}
  </EditContext.Provider>;
});

function StaleBranchDialog({ taskId, branches, onResolved }: { taskId: string; branches: TaskTextDraftV1[]; onResolved: () => void }) {
  const { t } = useTranslation('tasks');
  const coordinator = useEditorRuntime()?.coordinator ?? null;
  const [busy, setBusy] = useState(false);
  const restore = async (branchId: string) => {
    if (!coordinator || busy) return;
    setBusy(true);
    try { await coordinator.restoreBranch(taskId, branchId); onResolved(); }
    finally { setBusy(false); }
  };
  return <Dialog open><DialogContent surface="glass"><DialogHeader><DialogTitle>{t('taskExpand.staleTitle')}</DialogTitle><DialogDescription>{t('taskExpand.staleDescription')}</DialogDescription></DialogHeader><div className="max-h-72 space-y-2 overflow-y-auto">{branches.map((branch) => <Button variant="card" size="bare" key={branch.branchId} type="button" disabled={busy} className="w-full rounded-xl border-border p-3 text-left hover:bg-[var(--glass-hover)]" onClick={() => { void restore(branch.branchId); }}>
    <p className="truncate text-sm font-medium">{branch.draft.title || t('shared.untitled')}</p>
    <p className="mt-1 line-clamp-2 whitespace-pre-wrap text-xs text-muted-foreground">{branch.draft.description.slice(0, 160)}</p>
    <p className="mt-1 text-xs text-muted-foreground">{t('taskExpand.updatedAt', { time: new Date(branch.updatedAt).toLocaleString(intlLocale()) })}</p>
  </Button>)}</div></DialogContent></Dialog>;
}

function flattenTitle(value: string) {
  return value.replace(/[^\S\n]*[\r\n]+[^\S\n]*/g, ' ');
}

function fitTitle(node: HTMLTextAreaElement) {
  node.style.height = '0px';
  const style = getComputedStyle(node);
  const line = Number.parseFloat(style.lineHeight);
  const padding = Number.parseFloat(style.paddingTop) + Number.parseFloat(style.paddingBottom);
  const max = (Number.isFinite(line) ? line : 28) * 4 + padding;
  const next = Math.min(node.scrollHeight, max);
  node.style.height = `${next}px`;
  node.style.overflowY = node.scrollHeight > max + 1 ? 'auto' : 'hidden';
}

export function TaskTitleField({ className }: { className?: string }) {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const node = ref.current;
    const parent = node?.parentElement;
    if (!node || !parent) return;
    let width = parent.clientWidth;
    let frame = 0;
    const fit = () => fitTitle(node);
    fit();
    const observer = new ResizeObserver(() => {
      const next = parent.clientWidth;
      if (!next || next === width) return;
      width = next;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    observer.observe(parent);
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [edit.draft.title]);
  return <Textarea variant="inline" ref={ref} data-task-editor aria-label={t('taskExpand.titleLabel')} required rows={1} value={edit.draft.title} disabled={edit.readonly} onChange={(event) => edit.updateText({ title: flattenTitle(event.target.value) })} onPaste={(event) => {
    const text = event.clipboardData.getData('text');
    if (!/[\r\n]/.test(text)) return;
    event.preventDefault();
    const flat = flattenTitle(text);
    const node = event.currentTarget;
    const start = node.selectionStart ?? node.value.length;
    const end = node.selectionEnd ?? start;
    edit.updateText({ title: `${node.value.slice(0, start)}${flat}${node.value.slice(end)}` });
    const caret = start + flat.length;
    requestAnimationFrame(() => node.setSelectionRange(caret, caret));
  }} onKeyDown={edit.onTitleKeyDown} onCompositionStart={edit.onComposeStart} onCompositionEnd={edit.onComposeEnd} className={cn('task-writing task-title', edit.draft.status === 'done' && 'text-muted-foreground line-through', className)} />;
}

function TaskTitleSlot() {
  const edit = useEdit();
  return <div className="min-w-0 flex-1">{edit.textReady ? <TaskTitleField /> : <p role="status" className="py-1 text-sm text-muted-foreground">{translate('tasks:taskExpand.textLoading')}</p>}</div>;
}

function TaskStatusCheckbox() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const done = edit.draft.status === 'done';
  return <Checkbox shape="round" checked={done} aria-label={t(done ? 'shared.reopenTask' : 'shared.completeTask', { title: edit.draft.title })} disabled={edit.readonly} className="task-check-round mt-[5px] shrink-0" onChange={() => edit.setStatus(done ? 'todo' : 'done')} />;
}

const InfoRow = forwardRef<HTMLButtonElement, { icon: typeof CalendarDays; label: string; value: string; hasValue: boolean; disabled?: boolean; 'aria-label': string }>(function InfoRow({ icon: Icon, label, value, hasValue, ...props }, ref) {
  return <Button variant="row" size="bare" ref={ref} type="button" {...props} className="task-info-row">
    <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    <span className="w-20 shrink-0 text-left text-muted-foreground">{label}</span>
    <span className={cn('min-w-0 flex-1 truncate text-right', hasValue ? '' : 'text-muted-foreground')}>{value}</span>
  </Button>;
});

const detailTabs = [
  { section: 'details', icon: FileText },
  { section: 'materials', icon: FolderOpen },
  { section: 'context', icon: Layers3 },
] as const;

type DetailSection = (typeof detailTabs)[number]['section'];

function TaskBrief() {
  const { t } = useTranslation('app');
  const edit = useEdit();
  const topicId = edit.task.topicId ?? null;
  const brief = useQuery({ queryKey: ['brief', topicId], queryFn: ({ signal }) => api<{ content: string; manualNotes: string }>(`/api/v1/knowledge/brief?topicId=${encodeURIComponent(topicId ?? 'inbox')}`, { signal }) });
  return <section className="dovun-task-context"><h3>{t('companion.brief')}</h3>
    {brief.isLoading ? <p role="status">{t('shell.loadingTasks')}</p> : brief.error ? <p role="alert">{brief.error.message}</p> : <><BodyText text={brief.data?.content || t('companion.emptyContext')} format="markdown" />{brief.data?.manualNotes && <><h3>{t('companion.fixedNotes')}</h3><BodyText text={brief.data.manualNotes} /></>}</>}
  </section>;
}

export function TaskExpandBody({ fill = false, section = 'details' }: { fill?: boolean; section?: DetailSection }) {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const record = edit.textRecord;
  const textConflicts = Object.entries(record?.conflicts ?? {}) as Array<[TextField, NonNullable<TaskTextDraftV1['conflicts'][TextField]>]>;
  return <div data-task-editor className={cn('flex flex-col', fill && 'min-h-full')}>
    {textConflicts.length > 0 && <div role="alert" className="mb-3 rounded-xl border border-warning-border bg-warning-bg p-3 text-sm text-warning">
      <p className="flex items-center gap-2"><AlertTriangle className="size-4 shrink-0" aria-hidden />{t('taskExpand.conflictAlert')}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button type="button" size="sm" onClick={edit.resolveKeepMine}>{t('taskExpand.keepMine')}</Button>
        <Button type="button" variant="ghost" size="sm" onClick={edit.resolveKeepRemote}>{t('taskExpand.keepLatest')}</Button>
      </div>
      <pre className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap rounded-lg bg-black/5 p-2 text-xs dark:bg-white/5">{textConflicts.map(([field, conflict]) => t('taskExpand.conflictBlock', { field: fieldLabel(field), local: conflict.local.slice(0, 200) || t('taskExpand.emptyValue'), remote: conflict.remote.slice(0, 200) || t('taskExpand.emptyValue') })).join('\n\n')}</pre>
    </div>}
    {record?.blockedReason === 'invalid-title' && <div role="alert" className="mb-3 rounded-xl border border-warning-border bg-warning-bg p-3 text-sm text-warning">{t('taskExpand.emptyTitleBlocked')}</div>}
    <div hidden={section !== 'details'} className="task-info-rows mb-4 shrink-0">
      <TopicRow />
      <ScheduleControl />
      <RecurrenceControl />
      <ReminderControl />
      <EstimateControl />
      <FlagRow />
      <TagPicker />
      <StartFocusButton />
    </div>
    <div hidden={section !== 'details'} className="dovun-detail-writing">{edit.textReady && <TaskDescription key={edit.taskId} taskId={edit.taskId} value={edit.draft.description} readonly={edit.readonly} fill={fill} openDescription={edit.openDescription} onEdit={(description) => edit.updateText({ description })} onComposeStart={edit.onComposeStart} onComposeEnd={edit.onComposeEnd} onOpenLinkedTask={(taskId) => { void edit.openLinkedTask(taskId); }} />}
    <SaveStatusRow status={edit.textStatus} taskId={edit.taskId} /></div>
    <div hidden={section === 'context'}><TaskMaterials taskId={edit.taskId} topicId={edit.task?.topicId ?? null} description={edit.draft.description} readonly={edit.readonly} saveText={edit.saveText} onOpenLinkedTask={edit.openLinkedTask} /></div>
    <div hidden={section !== 'details'} className="mt-3 shrink-0"><SubtasksSection /></div>

    {section === 'context' && <TaskBrief />}
  </div>;
}

function TopicRow() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const [open, setOpen] = useState(false);
  const topicId = edit.draft.topicId ?? null;
  const name = topicId === null ? t('shared.inbox') : edit.topics.find((topic) => topic.id === topicId)?.name ?? edit.task.topic?.name ?? t('shared.inbox');
  const pick = (next: string | null) => {
    setOpen(false);
    if (next !== topicId) edit.setTopic(next);
  };
  return <Select open={open} onOpenChange={setOpen} value={topicId ?? 'inbox'} onValueChange={(value) => pick(value === 'inbox' ? null : value)} disabled={edit.readonly}>
    <SelectTrigger data-testid="task-topic-row" className={cn('task-info-row h-auto w-full border-0 bg-transparent p-0 shadow-none', edit.readonly && 'opacity-50')} aria-label={t('taskExpand.moveToList')}>
      <FolderKanban className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="w-20 shrink-0 text-left text-muted-foreground">{t('taskExpand.listLabel')}</span>
      <SelectValue className="min-w-0 flex-1 justify-end overflow-hidden text-right"><span className="task-place-chip max-w-full truncate">{name}</span></SelectValue>
    </SelectTrigger>
    <SelectContent data-task-editor aria-label={t('taskExpand.moveToList')} position="popper" align="start" collisionPadding={8} className="max-h-[min(24rem,var(--radix-select-content-available-height))] w-[var(--radix-select-trigger-width)] min-w-0 max-w-[calc(100vw-1rem)] [&_[data-radix-select-viewport]]:min-w-0 [&_[data-radix-select-viewport]>div]:block!">
      <SelectGroup>
        <SelectLabel className="whitespace-normal font-normal">{t('taskExpand.moveToListHint')}</SelectLabel>
        <SelectItem value="inbox" disabled={topicId === null} className="whitespace-normal [&>span:last-child]:min-w-0 [&>span:last-child]:[overflow-wrap:anywhere]">{t('shared.inbox')}</SelectItem>
        {edit.topics.map((topic) => <SelectItem key={topic.id} value={topic.id} disabled={topicId === topic.id} className="whitespace-normal [&>span:last-child]:min-w-0 [&>span:last-child]:[overflow-wrap:anywhere]">{topic.name}</SelectItem>)}
      </SelectGroup>
    </SelectContent>
  </Select>;
}

function FlagRow() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  return <div className="task-info-row">
    <Flag className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    <span className="w-20 shrink-0 text-left text-muted-foreground">{t('taskExpand.flag')}</span>
    <div role="group" aria-label={t('taskExpand.flag')} className="flex min-w-0 flex-1 items-center justify-end gap-0.5">
      {priorities.map((item) => <Button key={item.value} type="button" variant="ghost" size="icon-sm" disabled={edit.readonly} aria-pressed={edit.draft.priority === item.value} aria-label={t('taskExpand.flagOption', { label: item.label })} title={item.label} onClick={() => edit.setPriority(item.value)}><Flag className={cn(flagTone[item.value], edit.draft.priority === item.value && 'fill-current')} /></Button>)}
    </div>
  </div>;
}

function TagPicker() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const actions = useTodoActions();
  const [name, setName] = useState('');
  const selected = edit.tags.filter((tag) => edit.draft.tagIds?.includes(tag.id));
  const add = async () => {
    const value = name.trim();
    if (!value || edit.readonly || actions.pending) return;
    const existing = edit.tags.find((tag) => tag.name === value);
    if (existing) {
      if (!edit.draft.tagIds?.includes(existing.id)) edit.toggleTag(existing.id, true);
      setName('');
      return;
    }
    try {
      const created = await actions.write<Tag>('/api/tags', 'POST', { name: value }, ['tag-create'], t('taskExpand.tagCreated'));
      if (created.data?.id) edit.toggleTag(created.data.id, true);
      setName('');
    } catch { /* The shared write already reports the failure and keeps the typed name. */ }
  };
  return <Popover>
    <div className={cn('task-info-row', edit.readonly && 'opacity-50')}>
      <PopoverTrigger asChild>
        <Button variant="row" size="bare" type="button" className="flex min-w-0 flex-1 items-center gap-[0.625rem] bg-transparent p-0 text-left" aria-label={t('taskExpand.tags')} disabled={edit.readonly}>
          <Hash className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="w-20 shrink-0 text-left text-muted-foreground">{t('taskExpand.tags')}</span>
          {selected.length === 0 && <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">{t('taskExpand.set')}</span>}
        </Button>
      </PopoverTrigger>
      {selected.length > 0 && <div className="flex min-w-0 flex-wrap justify-end gap-1.5">{selected.map((tag) => <TagChip key={tag.id} className="inline-flex items-center gap-1" data-color={tag.color || 'violet'}>#{tag.name}{!edit.readonly && <Button variant="plain" size="bare" type="button" className="grid size-4 place-items-center rounded-full hover:bg-black/10 dark:hover:bg-white/10" aria-label={t('taskExpand.removeTag', { name: tag.name })} onClick={() => edit.toggleTag(tag.id, false)}><X className="size-3" /></Button>}</TagChip>)}</div>}
    </div>
    <PopoverContent data-task-editor className="space-y-2">
      <form className="space-y-1" onSubmit={(event) => { event.preventDefault(); void add(); }}>
        <Input aria-label={t('taskExpand.newTagName')} value={name} disabled={edit.readonly} placeholder={t('taskExpand.newTagPlaceholder')} onChange={(event) => setName(event.target.value)} className="h-8" />
        <Button type="submit" size="sm" className="w-full" disabled={edit.readonly || actions.pending || !name.trim()}>{t('taskExpand.addTag')}</Button>
      </form>
      <div className="max-h-56 space-y-1 overflow-y-auto">
        {!edit.tags.length && <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('taskExpand.tagHint')}</p>}
        {edit.tags.map((tag) => <label key={tag.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-[var(--glass-hover)]"><Checkbox  checked={edit.draft.tagIds?.includes(tag.id) ?? false} onChange={(event) => edit.toggleTag(tag.id, event.target.checked)} />{tag.name}</label>)}
      </div>
    </PopoverContent>
  </Popover>;
}

function CloseDetailButton() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  return <PanelNav close={{ onClick: edit.requestClose, label: t('taskExpand.close') }} />;
}

function ActivityButton({ onOpen }: { onOpen: () => void }) {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  return <Button type="button" variant="outline" size="sm" className="shrink-0 rounded-lg" aria-label={t('taskExpand.activity')} onClick={() => { void edit.saveText().then((saved) => { if (saved) onOpen(); }); }}>{t('taskExpand.activityShort')}</Button>;
}

type EditorCaret = { label: 'title' | 'details'; start: number; end: number };

function editorCaret(node: Element | null): EditorCaret | null {
  if (node instanceof HTMLTextAreaElement && node.getAttribute('aria-label') === translate('tasks:taskExpand.titleLabel')) return { label: 'title', start: node.selectionStart ?? 0, end: node.selectionEnd ?? 0 };
  const content = node?.closest(`[aria-label="${translate('tasks:descriptionEditor.detailsLabel')}"]`);
  if (content instanceof HTMLElement && content.closest('[data-task-editor]')) {
    const range = readDescriptionCaret(content);
    if (range) return { label: 'details', ...range };
  }
  return null;
}

function visibleEditor(label: EditorCaret['label']) {
  const selector = label === 'title' ? `textarea[aria-label="${translate('tasks:taskExpand.titleLabel')}"]` : `[aria-label="${translate('tasks:descriptionEditor.detailsLabel')}"]`;
  for (const node of document.querySelectorAll(selector)) {
    if (!(node instanceof HTMLElement) || !node.closest('[data-task-editor]')) continue;
    if (node.getClientRects().length === 0) continue;
    return node;
  }
  return null;
}

function placeCaret(caret: EditorCaret) {
  const node = visibleEditor(caret.label);
  if (!node) return false;
  if (caret.label === 'details') return placeDescriptionCaret(node, caret.start, caret.end);
  if (!(node instanceof HTMLTextAreaElement) || node.disabled) return false;
  node.focus();
  node.setSelectionRange(caret.start, caret.end);
  return document.activeElement === node;
}

function ParentTaskLink() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const parentId = edit.task.parentId ?? null;
  const query = useTask(parentId ?? '');
  if (parentId === null) return null;

  const unavailable = <div data-testid="task-parent-row" className="task-parent-row">{t('taskExpand.parentUnavailable')}</div>;
  const loading = <div data-testid="task-parent-row" className="task-parent-row" role="status">{t('taskExpand.parentLoading')}</div>;
  const notFound = query.error instanceof ApiError && query.error.status === 404;
  const parent = query.data;
  const matched = Boolean(parent && parent.id === parentId);
  const navigable = parentId !== edit.taskId && !notFound && matched && !parent?.deletedAt;

  const openParent = () => {
    if (!parentId || parentId === edit.taskId || !navigable) return;
    edit.openTask(parentId);
  };

  if (parentId === edit.taskId || notFound) return unavailable;
  if (parent && parent.id === parentId) {
    if (parent.deletedAt) return unavailable;
    return <div data-testid="task-parent-row" className="task-parent-row"><Button variant="plain" size="bare" type="button" data-testid="task-parent-link" className="task-parent-link" title={parent.title} aria-label={t('taskExpand.openParent', { title: parent.title })} onClick={openParent}><span data-testid="task-parent-title" className="task-parent-title">{parent.title}</span><ChevronRight aria-hidden="true" width={14} height={14} strokeWidth={1.5} className="task-parent-chevron" /></Button></div>;
  }
  if (parent && parent.id !== parentId) return unavailable;
  if (query.isFetching) return loading;
  if (query.isError) {
    return <div data-testid="task-parent-row" className="task-parent-row"><Button variant="plain" size="bare" type="button" className="task-parent-link" aria-label={t('taskExpand.parentRetryLabel')} onClick={() => { void query.refetch(); }}>{t('taskExpand.parentRetry')}</Button></div>;
  }
  return loading;
}

function rememberEditorCaret(pending: { current: EditorCaret | null }) {
  if (typeof document === 'undefined') return;
  const active = document.activeElement;
  if (active?.hasAttribute('data-task-table-scroll-control')) {
    pending.current = null;
    return;
  }
  const caret = editorCaret(active);
  if (caret) {
    pending.current = caret;
    return;
  }
  if (active instanceof HTMLElement && active !== document.body && !active.closest('[data-task-editor]')) pending.current = null;
}

function DetailFrame({ presentation, panelSlot, children }: { presentation: 'panel' | 'modal' | 'retained'; panelSlot: HTMLElement | null; children: ReactNode }) {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const [host] = useState(() => { const node = document.createElement('div'); node.className = 'flex h-full min-h-0 flex-col'; return node; });
  const [modalSlot, setModalSlot] = useState<HTMLDivElement | null>(null);
  const presentationRef = useRef(presentation);
  const pendingFocus = useRef<EditorCaret | null>(null);
  presentationRef.current = presentation;
  rememberEditorCaret(pendingFocus);
  usePageContext('task', { taskId: edit.taskId, taskRevision: edit.task.revision ?? null, label: t('taskExpand.contextLabel', { title: edit.task.title }), scope: edit.task.topicId ? { kind: 'topic', topicId: edit.task.topicId } : { kind: 'inbox' }, selectedTaskIds: [edit.taskId] });
  useLayoutEffect(() => {
    const slot = presentation === 'panel' ? panelSlot : presentation === 'modal' ? modalSlot : null;
    if (slot) { slot.appendChild(host); if (pendingFocus.current && placeCaret(pendingFocus.current)) pendingFocus.current = null; }
    return () => { host.remove(); };
  }, [host, presentation, panelSlot, modalSlot]);
  return <>
    {createPortal(<aside role={presentation === 'modal' ? undefined : 'dialog'} aria-modal={presentation === 'modal' ? undefined : false} aria-label={presentation === 'modal' ? undefined : t('taskExpand.detailLabel')} className="flex h-full min-h-0 flex-col">{children}</aside>, host)}
    {presentation === 'modal' && <Dialog open onOpenChange={(open) => { if (!open && presentationRef.current === 'modal') edit.requestClose(); }}><DialogContent showCloseButton={false} surface="glass" motion="none" className="flex h-[min(92dvh,840px)] max-h-[92dvh] max-w-[min(42rem,calc(100%-3rem))] flex-col overflow-hidden p-0" onPointerDownOutside={(event) => { const target = event.detail.originalEvent.target; if (inEditor(target) || (target instanceof Element && target.closest('[data-radix-popper-content-wrapper]'))) event.preventDefault(); }} onInteractOutside={(event) => { const target = event.target; if (target instanceof Element && (target.closest('[data-task-editor]') || target.closest('[data-radix-popper-content-wrapper]'))) event.preventDefault(); }} onOpenAutoFocus={(event) => { if (pendingFocus.current) event.preventDefault(); }} onCloseAutoFocus={(event) => { if (presentationRef.current !== 'modal') event.preventDefault(); }}><DialogTitle className="sr-only">{t('taskExpand.detailLabel')}</DialogTitle><DialogDescription className="sr-only">{t('taskExpand.detailDescription')}</DialogDescription><div ref={setModalSlot} className="h-full min-h-0" /></DialogContent></Dialog>}
  </>;
}

function TaskAssistantActions({ showAssistant = true, menu }: { showAssistant?: boolean; menu: TaskDetailMenu }) {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const [history, setHistory] = useState(false);
  return <div className="flex flex-wrap gap-2 pb-2">
    {showAssistant && <Button size="sm" variant="ghost" onClick={() => askAssistant()}>{t('taskExpand.assistant')}</Button>}
    <Button size="sm" variant="ghost" onMouseDown={(event) => event.preventDefault()} onClick={() => askAssistant({ kind: 'draft', title: edit.draft.title || t('taskExpand.currentDraft'), text: `${edit.draft.title}\n\n${edit.draft.description}`, taskId: edit.taskId, unsaved: true })}>{t('taskExpand.withDraft')}</Button>
    <Button size="sm" variant="ghost" data-testid="task-ai-history" onClick={() => setHistory(true)}>{t('taskExpand.aiHistory')}</Button>
    {!edit.task.parentId && <OrchestrationButton taskId={edit.taskId} disabled={edit.readonly} />}
    <AiHistoryDialog taskId={edit.taskId} open={history} onOpenChange={setHistory} />
    <TaskMenu {...menu} task={edit.task} />
  </div>;
}

/** 详情页「任务操作」菜单的接线：处理函数与任务行相同，group/index 是它在当前列表里的同级分组与位置。 */
export type TaskDetailMenu = TaskActionProps & { group: Task[]; index: number };

export const TaskDetailPane = forwardRef<TaskDetailHandle, Omit<Props, 'children' | 'fallback'> & { fallback?: Task; presentation: 'panel' | 'modal' | 'retained'; panelSlot: HTMLElement | null; showClose?: boolean; menu: TaskDetailMenu }>(function TaskDetailPane({ presentation, panelSlot, fallback, showClose = true, menu, ...props }, ref) {
  const [activity, setActivity] = useState(false);
  const [section, setSection] = useState<DetailSection>('details');
  const { t } = useTranslation('app');
  const placeholder: Task = fallback ?? { id: props.id, title: '', description: '', status: 'todo', priority: 'none', dueDate: null, estimatedMinutes: null, scheduledStart: null, scheduledEnd: null, resultSummary: '', recurrenceRule: '', topicId: null, parentId: null, tagIds: [], allowedTransitions: [] };
  return <TaskExpand ref={ref} {...props} fallback={placeholder} fallbackKnown={fallback !== undefined}>
    <DetailFrame presentation={presentation} panelSlot={panelSlot}>
      <div className="dovun-task-detail flex min-h-0 min-w-0 flex-1 flex-col">
        <div className="dovun-detail-tabs" role="tablist" aria-label={t('companion.details')}>
          {detailTabs.map(({ section: tab, icon: Icon }, index) => <Button
            variant="tab" size="bare" type="button" role="tab" key={tab}
            id={`detail-tab-${props.id}-${tab}`} aria-controls={`detail-panel-${props.id}`}
            aria-selected={section === tab} tabIndex={section === tab ? 0 : -1}
            onClick={() => setSection(tab)} onKeyDown={event => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
              event.preventDefault();
              const count = detailTabs.length;
              const offset = event.key === 'ArrowRight' ? 1 : -1;
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : (index + offset + count) % count;
              const nextTab = detailTabs[next].section;
              setSection(nextTab);
              const nextButton = document.getElementById(`detail-tab-${props.id}-${nextTab}`);
              nextButton?.focus({ preventScroll: true });
              nextButton?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }}
          >
            <Icon aria-hidden />
            <span>{t(`companion.${tab}`)}</span>
          </Button>)}
        </div>
        <header className="task-detail-header">
          <TaskAssistantActions showAssistant={presentation !== 'panel'} menu={menu} />
          <ParentTaskLink />
          <div data-testid="task-detail-title-row" className="flex min-w-0 items-start gap-2">{showClose && <CloseDetailButton />}<TaskStatusCheckbox /><TaskTitleSlot /><ActivityButton onOpen={() => setActivity(true)} /></div>
        </header>
        <div role="tabpanel" id={`detail-panel-${props.id}`} aria-labelledby={`detail-tab-${props.id}-${section}`} className="min-h-0 flex-1 overflow-y-auto px-5 pb-5"><TaskExpandBody fill section={section} /></div>
        {presentation === 'panel' && <footer className="dovun-task-assistant-footer"><Button onClick={() => askAssistant()}>{t('workRail.askAssistant')}</Button></footer>}
      </div>
    </DetailFrame>
    <TaskActivityDialog taskId={props.id} open={activity} onOpenChange={setActivity} />
  </TaskExpand>;
});

function StartFocusButton() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const { dispatch } = useFocus();
  return <Button variant="row" size="bare" type="button" className="task-info-row" disabled={edit.readonly} onClick={() => {
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission();
    dispatch({ type: 'START', taskId: edit.taskId, taskTitle: edit.draft.title, now: Date.now() });
    window.dispatchEvent(new CustomEvent('dovun-open-focus'));
  }}>
    <Timer className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    <span className="w-20 shrink-0 text-left text-muted-foreground">{t('taskExpand.startFocus')}</span>
    <span className="min-w-0 flex-1 truncate text-right" />
  </Button>;
}

function ScheduleControl() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<ScheduleValue>({ dueDate: null, scheduledStart: null, scheduledEnd: null });
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const openedTask = useRef(edit.task);
  const changeOpen = (next: boolean) => {
    if (lock.current) return;
    if (next) { openedTask.current = edit.task; setValue({ dueDate: edit.draft.dueDate, scheduledStart: edit.draft.scheduledStart, scheduledEnd: edit.draft.scheduledEnd }); }
    setOpen(next);
  };
  return <Popover open={open} onOpenChange={changeOpen}>
    <PopoverTrigger asChild><InfoRow icon={CalendarDays} label={t('taskExpand.schedule')} value={scheduleLabel(edit.draft)} hasValue={Boolean(edit.draft.dueDate || edit.draft.scheduledStart)} disabled={edit.readonly} aria-label={t('taskExpand.schedule')} /></PopoverTrigger>
    <PopoverContent data-task-editor collisionPadding={12} style={{ maxHeight: 'min(75dvh, var(--radix-popover-content-available-height))' }} className="max-h-[75dvh] w-[min(22rem,calc(100vw-2rem))] overflow-y-auto space-y-3" onPointerDown={(event) => event.stopPropagation()} onPointerDownOutside={keepSchedulePickerOpen} onInteractOutside={keepSchedulePickerOpen} onFocusOutside={keepSchedulePickerOpen}>
      <ScheduleFields value={value} onChange={setValue} estimatedMinutes={edit.draft.estimatedMinutes} disabled={saving} />
      <div className="flex justify-end gap-2"><Button type="button" variant="ghost" disabled={saving} onClick={() => changeOpen(false)}>{t('shared.cancel')}</Button><Button type="button" disabled={saving || Boolean(scheduleError(value))} onClick={() => {
        if (lock.current) return;
        lock.current = true; setSaving(true);
        void edit.setSchedule(value, openedTask.current).then((saved) => { if (saved) setOpen(false); }).finally(() => { lock.current = false; setSaving(false); });
      }}>{saving ? t('shared.saving') : t('taskExpand.saveSchedule')}</Button></div>
    </PopoverContent>
  </Popover>;
}

function EstimateControl() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const openedTask = useRef(edit.task);
  const minutes = value === '' ? null : Number(value);
  return <Popover open={open} onOpenChange={(next) => { if (lock.current) return; if (next) { openedTask.current = edit.task; setValue(String(edit.draft.estimatedMinutes ?? '')); } setOpen(next); }}>
    <PopoverTrigger asChild><InfoRow icon={Clock} label={t('taskExpand.estimate')} value={edit.draft.estimatedMinutes ? t('shared.minuteCount', { count: edit.draft.estimatedMinutes }) : t('taskExpand.set')} hasValue={Boolean(edit.draft.estimatedMinutes)} disabled={edit.readonly} aria-label={t('taskExpand.estimate')} /></PopoverTrigger>
    <PopoverContent data-task-editor className="w-64 space-y-3"><p className="text-xs text-muted-foreground">{t('taskExpand.estimateHint')}</p><Input type="number" min={1} max={10080} aria-label={t('taskExpand.estimateMinutes')} value={value} disabled={saving} onChange={(event) => setValue(event.target.value)} /><div className="flex justify-end gap-2"><Button variant="ghost" disabled={saving} onClick={() => setOpen(false)}>{t('shared.cancel')}</Button><Button disabled={saving || (minutes !== null && (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080))} onClick={() => {
      if (lock.current) return;
      lock.current = true; setSaving(true);
      void edit.setEstimate(minutes, openedTask.current).then((saved) => { if (saved) setOpen(false); }).finally(() => { lock.current = false; setSaving(false); });
    }}>{saving ? t('shared.saving') : t('shared.save')}</Button></div></PopoverContent>
  </Popover>;
}

function RecurrenceControl() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const current = edit.draft.recurrenceRule ?? '';
  const choose = (rule: string) => {
    if (lock.current) return;
    lock.current = true; setSaving(true);
    void edit.setRecurrence(rule, edit.task).then((saved) => { if (saved) setOpen(false); }).finally(() => { lock.current = false; setSaving(false); });
  };
  return <Popover open={open} onOpenChange={(next) => { if (lock.current) return; setOpen(next); }}>
    <PopoverTrigger asChild><InfoRow icon={Repeat} label={t('taskExpand.recurrence')} value={recurrenceLabel(current)} hasValue={Boolean(current)} disabled={edit.readonly} aria-label={t('taskExpand.recurrence')} /></PopoverTrigger>
    <PopoverContent data-task-editor className="w-60 space-y-1">
      <p className="px-1 pb-1 text-xs text-muted-foreground">{t('taskExpand.recurrenceHint')}</p>
      {recurrencePresets.map((preset) => <Button key={preset.key} type="button" variant="ghost" size="sm" className="w-full justify-start" disabled={saving} aria-pressed={current === preset.rule} onClick={() => choose(preset.rule)}>{recurrenceLabel(preset.rule)}</Button>)}
    </PopoverContent>
  </Popover>;
}

function ReminderControl() {
  const { t } = useTranslation('tasks');
  const edit = useEdit();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const current = edit.draft.reminderMinutesBefore ?? null;
  const choose = (value: number | null) => {
    if (lock.current) return;
    lock.current = true; setSaving(true);
    void edit.setReminder(value, edit.task).then((saved) => { if (saved) setOpen(false); }).finally(() => { lock.current = false; setSaving(false); });
  };
  return <Popover open={open} onOpenChange={(next) => { if (lock.current) return; setOpen(next); }}>
    <PopoverTrigger asChild><InfoRow icon={Bell} label={t('taskExpand.reminder')} value={reminderLabel(current)} hasValue={current !== null && current !== -1} disabled={edit.readonly} aria-label={t('taskExpand.reminder')} /></PopoverTrigger>
    <PopoverContent data-task-editor className="w-60 space-y-1">
      <p className="px-1 pb-1 text-xs text-muted-foreground">{t('taskExpand.reminderHint')}</p>
      {reminderPresets.map((preset) => <Button key={preset.key} type="button" variant="ghost" size="sm" className="w-full justify-start" disabled={saving} aria-pressed={current === preset.value} onClick={() => choose(preset.value)}>{reminderLabel(preset.value)}</Button>)}
    </PopoverContent>
  </Popover>;
}

export { saveStatusLabel };
