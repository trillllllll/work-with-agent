import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, ListChecks, LoaderCircle, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { ChoiceList } from '@/components/ui/choice-list.js';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog.js';
import { Input } from '@/components/ui/input.js';
import type { HarnessSettingsChange, HarnessSettingsView } from '../../../../server/src/node-agent/harness-protocol.js';
import { HarnessSandboxChoices } from './HarnessSettings.js';

import { chooseOpenCodeModel, editOpenCodeDraft, openCodeDraft, openCodeSaveChanges, reconcileOpenCodeDraft, type OpenCodeDraft, type OpenCodeSelection } from './openCodeSettingsState.js';

type RefreshState = 'idle' | 'loading' | 'ready' | 'failed';

/** An editable selection is committed only after native confirmation. */
export function OpenCodeSessionSettings({ settings, online, supported, busy, refreshing, refreshError, saving, saved, error, onRefresh, onSave, onRetry, dshPermission }: {
  settings?: HarnessSettingsView;
  online: boolean;
  supported: boolean;
  busy: boolean;
  refreshing: RefreshState;
  refreshError: string | null;
  saving: boolean;
  saved: boolean;
  error: string | null;
  onRefresh: () => void;
  onRetry?: () => void;
  onSave: (changes: HarnessSettingsChange, revision: number) => void;
  dshPermission?: { disabled: boolean; change: (changes: HarnessSettingsChange) => void };
}) {
  const { t } = useTranslation('workspace');
  const dsh = !!dshPermission;
  const [draftState, setDraft] = useState<OpenCodeDraft | null>(null);
  const draft = draftState?.selection;
  const dirty = draftState?.dirty;
  const [query, setQuery] = useState('');
  const [modelList, setModelList] = useState<HTMLDivElement | null>(null);
  const savedModelRow = useRef<HTMLButtonElement>(null);
  const alignSavedModel = useRef(false);
  const savedModel = settings?.model;
  const models = settings?.models;
  useLayoutEffect(() => {
    const row = savedModelRow.current;
    if (!alignSavedModel.current || !modelList?.clientHeight || !row) return;
    alignSavedModel.current = false;
    // Move only the model list. Focus and any enclosing scroll position stay with the dialog.
    const listBounds = modelList.getBoundingClientRect();
    const scale = listBounds.height / modelList.offsetHeight;
    const top = listBounds.top + modelList.clientTop * scale;
    const bottom = top + modelList.clientHeight * scale;
    const bounds = row.getBoundingClientRect();
    if (bounds.top < top) modelList.scrollTop += Math.floor((bounds.top - top) / scale);
    else if (bounds.bottom > bottom) modelList.scrollTop += Math.ceil((bounds.bottom - bottom) / scale);
  }, [modelList, models, savedModel]);
  useEffect(() => {
    if (settings) setDraft((current) => reconcileOpenCodeDraft(current, settings, saved, dsh));
  }, [settings, saved, dsh]);
  const loading = refreshing === 'loading' || refreshing === 'idle';
  const ready = online && refreshing === 'ready' && !!settings?.catalogAvailable;
  const selected = settings?.models.find((model) => model.id === draft?.model);
  const committed = settings?.models.find((model) => model.id === settings.model);
  const modelName = committed?.label ?? settings?.model ?? t('harness.settings.followDefault');
  const stale = !!draft && !!settings && draft.revision !== settings.revision;
  const disabled = !ready || busy || saving || !draft;
  const changes = dsh && !draft?.model ? null : openCodeSaveChanges(draftState, settings);
  const effortName = (effort: string | null | undefined) => effort
    ? t('harness.settings.efforts.' + effort, { defaultValue: effort }) : t('harness.settings.defaultEffort');
  const committedSummary = [modelName, effortName(settings?.effort),
    settings?.planAvailable || settings?.mode === 'plan' ? t(settings.mode === 'plan' ? 'harness.settings.planMode' : 'harness.settings.defaultMode') : null]
    .filter(Boolean).join(' · ');
  function edit(changes: Partial<OpenCodeSelection>) {
    setDraft((current) => editOpenCodeDraft(current, changes));
  }
  return <Dialog onOpenChange={(open) => {
    alignSavedModel.current = dsh && open;
    if (open) onRefresh();
    else setQuery('');
  }}>
    <DialogTrigger asChild>
      <Button type="button" variant="ghost" size="sm" className="harness-settings-pill"
        aria-label={t('harness.settings.title')} aria-busy={online && loading} title={online && loading ? t('harness.settings.openCodeLoading') : modelName}>
        {online && loading ? <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" /> : settings?.mode === 'plan' ? <ListChecks aria-hidden="true" className="size-3.5" /> : <SlidersHorizontal aria-hidden="true" className="size-3.5" />}
        <span className="min-w-0 truncate">{settings?.mode === 'plan' ? t('harness.settings.planMode') + ' · ' : ''}{modelName}</span>
        <ChevronDown aria-hidden="true" className="size-3" />
      </Button>
    </DialogTrigger>
    <DialogContent className="flex max-h-[85dvh] flex-col overflow-hidden">
      <DialogHeader>
        <DialogTitle>{t('harness.settings.title')}</DialogTitle>
        <DialogDescription>{t(dsh ? 'harness.settings.nextTurn' : 'harness.settings.openCodePermissions')}</DialogDescription>
      </DialogHeader>
      <div className="glass-scrollbar min-h-0 space-y-4 overflow-y-auto">
        {!supported ? <p role="status" className="text-sm text-muted-foreground">{t('harness.settings.openCodeUpdate')}</p>
          : !online ? <p role="status" className="text-sm text-muted-foreground">{t('harness.settings.openCodeOffline')}</p>
          : loading ? <p role="status" className="text-sm text-muted-foreground">{t('harness.settings.openCodeLoading')}</p>
          : refreshError || refreshing === 'failed' || !settings?.catalogAvailable ? <p role="alert" className="text-sm text-destructive">
            {refreshError || t('harness.settings.catalogUnavailable')}</p> : null}
        {settings && draft && <>
          <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
            {t(ready ? 'harness.settings.openCodeCommitted' : 'harness.settings.openCodeLastRead', { summary: committedSummary })}
          </p>
          {!draft.model && <p role="status" className="text-sm text-muted-foreground">{t('harness.settings.followDefault')}</p>}
          {draft.model && !selected && settings.catalogAvailable && <p role="status" className="text-sm text-muted-foreground">
            {t('harness.settings.currentModelUnavailable', { model: draft.model })}</p>}
          {settings.models.length > 10 && <Input value={query} onChange={(event) => {
            alignSavedModel.current = false;
            setQuery(event.target.value);
          }}
            aria-label={t('harness.settings.search')} placeholder={t('harness.settings.search')} />}
          {settings.models.length > 0 && <div className="glass-scrollbar max-h-52 overflow-y-auto"
            ref={dsh ? setModelList : undefined} onScroll={dsh ? () => { alignSavedModel.current = false; } : undefined}>
            <ChoiceList label={t('harness.settings.model')} options={settings.models.filter((model) => (model.label + ' ' + model.id).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))}
              value={draft.model ?? ''} disabled={disabled} anchor={dsh && savedModel ? { id: savedModel, ref: savedModelRow } : undefined}
              onChange={(model) => setDraft((current) => chooseOpenCodeModel(current, settings, model, dsh))} />
          </div>}
          {settings.catalogAvailable && !settings.models.length && <p role="status" className="text-sm text-muted-foreground">{t('harness.settings.catalogEmpty')}</p>}
          {draft.effort && selected && !selected.efforts.includes(draft.effort) && <p role="alert" className="text-sm text-destructive">
            {t('harness.settings.openCodeEffortUnavailable', { effort: effortName(draft.effort) })}</p>}
          {draft.model && (!dsh || !!selected?.efforts.length) && <ChoiceList label={t('harness.settings.effort')} value={draft.effort ?? '__default__'} disabled={disabled || !selected}
            options={[...(!dsh || !selected?.defaultEffort ? [{ id: '__default__', label: t('harness.settings.defaultEffort') }] : []),
              ...(selected?.efforts ?? []).map((id) => ({ id, label: effortName(id) }))]}
            onChange={(effort) => edit({ effort: effort === '__default__' ? null : effort })} />}
          {(settings.planAvailable || draft.mode === 'plan') && <ChoiceList label={t('harness.settings.mode')} value={draft.mode} disabled={disabled}
            options={[{ id: 'default', label: t('harness.settings.defaultMode') }, ...(settings.planAvailable ? [{ id: 'plan', label: t('harness.settings.planMode') }] : [])]}
            onChange={(mode) => edit({ mode: mode === 'plan' ? 'plan' : 'default' })} />}
          {stale && <div className="space-y-2">
            <p role="alert" className="text-sm text-destructive">{t('harness.settings.openCodeStale')}</p>
            <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => edit({ revision: settings.revision })}>
              {t('harness.settings.keepDraft')}</Button>
          </div>}
          {dirty && !saving && <p className="text-xs text-muted-foreground">{t('harness.settings.openCodeDraft')}</p>}
        </>}
        {settings && dshPermission && <HarnessSandboxChoices settings={settings} harness="dsh" mode={settings.mode}
          disabled={dshPermission.disabled} onChange={dshPermission.change} />}
      </div>
      {saving && !error && <p role="status" className="text-sm text-muted-foreground">{t('harness.settings.saving')}</p>}
      {saved && !dirty && <p role="status" className="text-sm text-muted-foreground">{t('harness.settings.saved')}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <DialogFooter className="sm:flex-wrap">
        {onRetry && <Button type="button" variant="outline" onClick={onRetry}>{t('harness.retry')}</Button>}
        <Button type="button" variant="outline" disabled={!online || busy || saving || refreshing === 'loading'} onClick={onRefresh}>
          {t('harness.settings.refreshSettings')}</Button>
        {dirty && settings && <Button type="button" variant="outline" disabled={busy || saving} onClick={() => {
          setDraft(openCodeDraft(settings));
        }}>{t('harness.settings.discardDraft')}</Button>}
        <Button type="button" disabled={disabled || !changes} onClick={() => {
          if (draft && changes) onSave(changes, draft.revision);
        }}>{t('harness.settings.save')}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
