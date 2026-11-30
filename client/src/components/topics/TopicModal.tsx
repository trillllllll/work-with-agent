import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, XIcon } from 'lucide-react';
import { tagColors } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { Label } from '@/components/ui/label.js';
import { Textarea } from '@/components/ui/textarea.js';
import { FormDialog } from '@/components/dialogs/FormDialog.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import './topic-edit.css';

type TopicModalProps = {
  form: any;
  onChange: (form: any) => void;
  onClose: () => void;
  onSave: () => void;
  onDelete?: () => void;
  busy?: boolean;
};

export function TopicModal(props: TopicModalProps) {
  return props.form.id ? <TopicEditDialog {...props} /> : <TopicCreateDialog {...props} />;
}

/** New-list form: unchanged from before the edit-list redesign. */
function TopicCreateDialog({ form, onChange, onClose, onSave, onDelete, busy = false }: TopicModalProps) {
  const { t } = useTranslation('settings');
  const submit = (event: FormEvent) => { event.preventDefault(); onSave(); };
  return (
    <FormDialog title={form.id ? t('topicModal.editTitle') : t('topicModal.createTitle')} description={t('topicModal.description')} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="mb-4">
          <Label htmlFor="topic-name">{t('topicModal.name')}</Label>
          <Input id="topic-name" required value={form.name} onChange={(event) => onChange({ ...form, name: event.target.value })} placeholder={t('topicModal.namePlaceholder')} />
        </div>
        <div className="mb-4">
          <Label>{t('topicModal.color')}</Label>
          <div className="flex items-center gap-1.5" role="group" aria-label={t('topicModal.colorGroup')}>{tagColors.map((color) => <Button variant="plain" size="bare" key={color.id} type="button" className="tag-color-swatch" data-color={color.id} aria-label={color.label} aria-pressed={(form.color || 'slate') === color.id} onClick={() => onChange({ ...form, color: color.id })} />)}</div>
        </div>
        <Disclosure className="disclosure mb-4"><DisclosureTrigger className="mb-3 cursor-pointer text-sm text-muted-foreground">{t('topicModal.exploration')}</DisclosureTrigger><div className="mb-4">
          <Label htmlFor="topic-description">{t('topicModal.descriptionLabel')}</Label>
          <Textarea id="topic-description" value={form.description ?? ''} onChange={(event) => onChange({ ...form, description: event.target.value })} placeholder={t('topicModal.descriptionPlaceholder')} />
        </div>
        <div className="mb-4 space-y-2"><Label htmlFor="topic-goal">{t('topicModal.goal')}</Label><Textarea id="topic-goal" rows={2} value={form.goal ?? ''} onChange={(event) => onChange({ ...form, goal: event.target.value })} placeholder={t('topicModal.goalPlaceholder')} /><Label htmlFor="topic-goal-due" className="text-xs text-muted-foreground">{t('topicModal.goalDue')}</Label><Input id="topic-goal-due" type="date" value={form.goalDueDate ?? ''} onChange={(event) => onChange({ ...form, goalDueDate: event.target.value || null })} /></div>
        <Label htmlFor="topic-exploration" className="mb-5 flex items-center gap-2 font-normal">
          <Checkbox id="topic-exploration"  className="size-3.5 accent-primary" checked={form.isExploration} onChange={(event) => onChange({ ...form, isExploration: event.target.checked })} />
          {t('topicModal.stillExploring')}
        </Label></Disclosure>
        <div className="flex items-center justify-between gap-2 border-t pt-4">
          {form.id && onDelete ? <Button type="button" variant="outline" disabled={busy} onClick={onDelete}>{t('topicModal.archive')}</Button> : <span />}
          <div className="flex gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>{t('actions.cancel')}</Button>
          <Button disabled={busy}>{busy ? t('topicModal.saving') : t('topicModal.save')}</Button>
          </div>
        </div>
      </form>
    </FormDialog>
  );
}

const editableKeys = ['name', 'color', 'goal', 'goalDueDate', 'description', 'isExploration'] as const;
const normalized = (form: any, key: (typeof editableKeys)[number]) => key === 'color' ? form.color || 'slate' : key === 'isExploration' ? Boolean(form.isExploration) : form[key] ?? '';

/**
 * Edit-list form. Name, color and goal are primary; description and exploration fold away;
 * archive sits apart from Save/Cancel. Save, archive and close still go through the caller.
 */
function TopicEditDialog({ form, onChange, onClose, onSave, onDelete, busy = false }: TopicModalProps) {
  const { t } = useTranslation('settings');
  const [initial] = useState(form);
  const [nameError, setNameError] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const dueRef = useRef<HTMLInputElement>(null);
  // The caller swallows save errors and keeps the form mounted; success unmounts it.
  // So a save we started that settles while we are still mounted did not persist.
  const saveAttempt = useRef(false);
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy && saveAttempt.current) {
      saveAttempt.current = false;
      setSaveFailed(true);
      bodyRef.current?.scrollTo({ top: 0 });
    }
    wasBusy.current = busy;
  }, [busy]);

  const dirty = editableKeys.some((key) => normalized(form, key) !== normalized(initial, key));
  const peek = [form.description?.trim() ? t('topicModal.peekDescription') : '', form.isExploration ? t('topicModal.peekExploring') : ''].filter(Boolean).join(t('topicModal.peekSeparator'));
  const close = () => { if (!busy) onClose(); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    if (!form.name?.trim()) { setNameError(true); nameRef.current?.focus(); return; }
    setSaveFailed(false);
    saveAttempt.current = true;
    onSave();
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent surface="glass" showCloseButton={false} className="topic-edit-dialog flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0" onOpenAutoFocus={(event) => { event.preventDefault(); nameRef.current?.focus(); }}>
        <DialogHeader className="topic-edit-head shrink-0 border-b glass-divider">
          <Button type="button" variant="ghost" size="icon-sm" disabled={busy} onClick={close} aria-label={t('topicModal.close')}><XIcon /></Button>
          <div>
            <DialogTitle>{t('topicModal.editTitle')}</DialogTitle>
            <DialogDescription>{t('topicModal.editDescription')}</DialogDescription>
          </div>
        </DialogHeader>
        <form onSubmit={submit} noValidate className="contents">
          <div ref={bodyRef} className="topic-edit-body">
            {saveFailed && <div className="topic-edit-banner" role="alert">{t('topicModal.saveFailed')}</div>}

            <section className="topic-edit-section" aria-labelledby="topic-edit-basic">
              <h3 className="topic-edit-section-title" id="topic-edit-basic">{t('topicModal.sectionBasic')}</h3>
              <div className="topic-edit-field">
                <div className="topic-edit-label-row"><Label htmlFor="topic-name">{t('topicModal.name')}</Label><span className="topic-edit-hint" aria-hidden>{t('topicModal.required')}</span></div>
                <Input ref={nameRef} id="topic-name" required autoComplete="off" aria-invalid={nameError || undefined} aria-describedby={nameError ? 'topic-name-error' : undefined} value={form.name} onChange={(event) => { if (event.target.value.trim()) setNameError(false); onChange({ ...form, name: event.target.value }); }} placeholder={t('topicModal.namePlaceholder')} />
                {nameError && <div className="topic-edit-error" id="topic-name-error">{t('topicModal.nameRequired')}</div>}
              </div>
              <div className="topic-edit-field">
                <div className="topic-edit-label-row text-sm leading-none font-medium" aria-hidden>{t('topicModal.color')}</div>
                <div className="topic-edit-swatches" role="group" aria-label={t('topicModal.colorGroup')}>{tagColors.map((color) => <Button variant="plain" size="bare" key={color.id} type="button" className="tag-color-swatch" data-color={color.id} aria-label={color.label} aria-pressed={(form.color || 'slate') === color.id} onClick={() => onChange({ ...form, color: color.id })} />)}</div>
              </div>
            </section>

            <section className="topic-edit-section" aria-labelledby="topic-edit-goal">
              <h3 className="topic-edit-section-title" id="topic-edit-goal">{t('topicModal.goal')} <span>· {t('topicModal.goalHint')}</span></h3>
              <div className="topic-edit-field">
                <Label htmlFor="topic-goal" className="mb-1.5">{t('topicModal.goal')}</Label>
                <Textarea id="topic-goal" rows={2} value={form.goal ?? ''} onChange={(event) => onChange({ ...form, goal: event.target.value })} placeholder={t('topicModal.goalPlaceholder')} />
              </div>
              <div className="topic-edit-field">
                <Label htmlFor="topic-goal-due" className="mb-1.5">{t('topicModal.goalDue')}</Label>
                <div className="topic-edit-date">
                  <Input ref={dueRef} id="topic-goal-due" type="date" value={form.goalDueDate ?? ''} onChange={(event) => onChange({ ...form, goalDueDate: event.target.value || null })} />
                  <Button type="button" variant="ghost" disabled={!form.goalDueDate} onClick={() => { onChange({ ...form, goalDueDate: null }); dueRef.current?.focus(); }}>{t('topicModal.clearDue')}</Button>
                </div>
              </div>
            </section>

            <section className="topic-edit-section">
              <Disclosure className="topic-edit-more">
                <DisclosureTrigger className="text-sm text-muted-foreground"><span>{t('topicModal.more')}{peek && <span className="topic-edit-peek">· {peek}</span>}</span><ChevronRight aria-hidden /></DisclosureTrigger>
                <div className="topic-edit-more-body">
                  <div className="topic-edit-field">
                    <Label htmlFor="topic-description" className="mb-1.5">{t('topicModal.descriptionLabel')}</Label>
                    <Textarea id="topic-description" value={form.description ?? ''} onChange={(event) => onChange({ ...form, description: event.target.value })} placeholder={t('topicModal.descriptionPlaceholder')} />
                  </div>
                  <div className="topic-edit-field">
                    <Label htmlFor="topic-exploration" className="flex items-center gap-2 font-normal">
                      <Checkbox id="topic-exploration" className="size-3.5 accent-primary" checked={Boolean(form.isExploration)} onChange={(event) => onChange({ ...form, isExploration: event.target.checked })} />
                      {t('topicModal.stillExploring')}
                    </Label>
                  </div>
                </div>
              </Disclosure>
            </section>

            {onDelete && <section className="topic-edit-section" aria-labelledby="topic-edit-archive">
              <div className="topic-edit-archive">
                <p><strong id="topic-edit-archive">{t('topicModal.archive')}</strong>{t('topicModal.archiveHint')}</p>
                <Button type="button" variant="outline" className="topic-edit-archive-button" disabled={busy} onClick={() => { setSaveFailed(false); saveAttempt.current = false; onDelete(); }}>{t('topicModal.archiveAction')}</Button>
              </div>
            </section>}
          </div>
          <div className="topic-edit-foot">
            <span className="topic-edit-dirty" aria-live="polite">{dirty ? t('topicModal.dirty') : ''}</span>
            <Button type="button" variant="outline" disabled={busy} onClick={close}>{t('actions.cancel')}</Button>
            <Button type="submit" disabled={busy}>{busy ? t('topicModal.saving') : t('topicModal.save')}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
