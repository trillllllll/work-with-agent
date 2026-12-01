import { describe, expect, it } from 'vitest';
import type { HarnessSettingsView } from '../../../../server/src/node-agent/harness-protocol.js';
import { chooseOpenCodeModel, editOpenCodeDraft, needsOpenCodeRefresh, openCodeDraft, openCodeSaveChanges, reconcileOpenCodeDraft } from './openCodeSettingsState.js';

const settings: HarnessSettingsView = {
  model: 'fixture/aware', effort: 'high', mode: 'default', revision: 2, permission: 'workspace', catalogAvailable: true, planAvailable: true,
  models: [
    { id: 'fixture/aware', label: 'Aware', efforts: ['low', 'high'], defaultEffort: null },
    { id: 'fixture/plain', label: 'Plain', efforts: [], defaultEffort: null },
    { id: 'fixture/other', label: 'Other', efforts: ['high'], defaultEffort: null },
  ],
};

describe('OpenCode setting draft and refresh state', () => {
  it('refreshes every entry/epoch and every panel request, without repeating a completed entry refresh', () => {
    expect(needsOpenCodeRefresh(1, null, false)).toBe(true);
    expect(needsOpenCodeRefresh(1, 1, false)).toBe(false);
    expect(needsOpenCodeRefresh(1, 1, true)).toBe(true);
    expect(needsOpenCodeRefresh(2, 1, false)).toBe(true);
  });
  it('changes draft only; removes incompatible effort and saves complete settings including explicit default effort', () => {
    const draft = chooseOpenCodeModel(openCodeDraft(settings), settings, 'fixture/plain')!;
    expect(draft).toEqual({ dirty: true, selection: { model: 'fixture/plain', effort: null, mode: 'default', revision: 2 } });
    expect(settings).toMatchObject({ model: 'fixture/aware', effort: 'high', revision: 2 }); // send stays on committed snapshot
    expect(openCodeSaveChanges(draft, settings)).toEqual({ model: 'fixture/plain', effort: null, mode: 'default' });
    expect(chooseOpenCodeModel(openCodeDraft(settings), settings, 'fixture/other')?.selection.effort).toBe('high');
    expect(openCodeSaveChanges(editOpenCodeDraft(draft, { effort: 'high' }), settings)).toBeNull();
  });
  it('retains failed and unconfirmed drafts, detects native revision changes, and only clears after receipt and readback match', () => {
    const draft = editOpenCodeDraft(openCodeDraft(settings), { effort: null, mode: 'plan' })!;
    expect(reconcileOpenCodeDraft(draft, settings, false)).toBe(draft);
    expect(reconcileOpenCodeDraft(draft, settings, true)).toBe(draft);
    const external = { ...settings, effort: 'low', revision: 3 };
    expect(reconcileOpenCodeDraft(draft, external, false)).toBe(draft);
    expect(openCodeSaveChanges(draft, external)).toBeNull();
    const rebased = editOpenCodeDraft(draft, { revision: 3 })!;
    expect(openCodeSaveChanges(rebased, external)).toEqual({ model: 'fixture/aware', effort: null, mode: 'plan' });
    const confirmed = { ...external, effort: null, mode: 'plan' as const, revision: 4 };
    expect(reconcileOpenCodeDraft(rebased, confirmed, true)).toEqual(openCodeDraft(confirmed));
    expect(reconcileOpenCodeDraft(openCodeDraft(settings), external, false)).toEqual(openCodeDraft(external));
  });
  it('disallows save when the catalog failed or the model/plan is no longer supported, without picking a replacement', () => {
    const draft = editOpenCodeDraft(openCodeDraft(settings), { mode: 'plan' });
    expect(openCodeSaveChanges(draft, { ...settings, catalogAvailable: false })).toBeNull();
    expect(openCodeSaveChanges(draft, { ...settings, models: settings.models.slice(1) })).toBeNull();
    expect(openCodeSaveChanges(draft, { ...settings, planAvailable: false })).toBeNull();
    const nativeDefault = { ...settings, model: null, effort: null };
    expect(openCodeSaveChanges(openCodeDraft(nativeDefault), nativeDefault)).toEqual({ effort: null, mode: 'default' });
  });
});
