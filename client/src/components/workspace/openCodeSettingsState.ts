import type { HarnessSettingsChange, HarnessSettingsView } from '../../../../server/src/node-agent/harness-protocol.js';

export type OpenCodeSelection = Pick<HarnessSettingsView, 'model' | 'effort' | 'mode' | 'revision'>;
export type OpenCodeDraft = { selection: OpenCodeSelection; dirty: boolean };

export function openCodeDraft(settings: HarnessSettingsView): OpenCodeDraft {
  const { model, effort, mode, revision } = settings;
  return { selection: { model, effort, mode, revision }, dirty: false };
}

function matches(a: OpenCodeSelection, b: OpenCodeSelection) {
  return a.model === b.model && a.effort === b.effort && a.mode === b.mode;
}

/** Refreshes never discard an edited draft. A successful receipt clears it only
 * once the corresponding committed snapshot also matches the requested values. */
export function reconcileOpenCodeDraft(current: OpenCodeDraft | null, settings: HarnessSettingsView, saved: boolean, useNativeDefault = false): OpenCodeDraft {
  const confirmed = current && (matches(current.selection, settings)
    || useNativeDefault && current.selection.model === settings.model && current.selection.effort === null);
  if (current?.dirty && !(saved && confirmed)) return current;
  if (current && !current.dirty && matches(current.selection, settings) && current.selection.revision === settings.revision) return current;
  return openCodeDraft(settings);
}

export function editOpenCodeDraft(current: OpenCodeDraft | null, changes: Partial<OpenCodeSelection>): OpenCodeDraft | null {
  return current && { selection: { ...current.selection, ...changes }, dirty: true };
}

export function chooseOpenCodeModel(current: OpenCodeDraft | null, settings: HarnessSettingsView, model: string, useNativeDefault = false) {
  if (!current || current.selection.model === model) return current;
  const next = settings.models.find((item) => item.id === model);
  if (!next) return current;
  return editOpenCodeDraft(current, { model, effort: current.selection.effort && next.efforts.includes(current.selection.effort)
    ? current.selection.effort : useNativeDefault ? next.defaultEffort : null });
}

export function openCodeSaveChanges(draft: OpenCodeDraft | null, settings: HarnessSettingsView | undefined): HarnessSettingsChange | null {
  if (!draft || !settings?.catalogAvailable || draft.selection.revision !== settings.revision) return null;
  const { model, effort, mode } = draft.selection;
  const selected = settings.models.find((item) => item.id === model);
  if ((model && !selected) || (effort && !selected?.efforts.includes(effort)) || (mode === 'plan' && !settings.planAvailable)) return null;
  return { ...(model ? { model } : {}), effort, mode };
}

export function needsOpenCodeRefresh(epoch: number, lastEntryEpoch: number | null, panelRequested: boolean) {
  return lastEntryEpoch !== epoch || panelRequested;
}
