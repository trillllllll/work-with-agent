import { describe, expect, it } from 'vitest';
import type { Settings } from './api.js';
import { mergeModelSelectionResponse, modelSelectionProblem, resolveModelSelection, savedModelSelection, subscriptionProfile } from './model-selection.js';

const settings = {
  baseUrl: 'https://global.example.invalid/v1', model: 'global-model', apiKeyConfigured: true, apiKeyMasked: 'syn...ture', activeProfileId: 'global',
  profiles: [
    { id: 'global', name: 'Global', baseUrl: 'https://global.example.invalid/v1', model: 'global-model', contextWindow: null, apiKeyConfigured: true, apiKeyMasked: 'syn...ture' },
    { id: 'kimi', source: 'kimi-code' as const, name: 'Kimi synthetic', baseUrl: 'https://api.kimi.com/coding/v1', model: 'k3', contextWindow: null, apiKeyConfigured: true, apiKeyMasked: 'sk-...ture' },
  ],
  identityModels: { work: { model: 'global-model' }, study: { model: 'study-model' } },
  modelSelections: { work: { source: 'api' as const }, study: { source: 'kimi-code' as const, profileId: 'kimi' } },
} satisfies Settings;

describe('assistant model selection', () => {
  it('reads each identity independently and treats a missing record as the metered default', () => {
    expect(savedModelSelection(settings, 'work')).toBe('');
    expect(savedModelSelection(settings, 'study')).toBe('kimi');
    expect(savedModelSelection({ ...settings, modelSelections: { work: null, study: null } }, 'study')).toBe('');
    expect(savedModelSelection(undefined, 'work')).toBe('');
  });

  it('only accepts a saved Kimi Code profile as a subscription target', () => {
    expect(subscriptionProfile(settings, 'kimi')?.model).toBe('k3');
    expect(subscriptionProfile(settings, 'global')).toBeUndefined();
    expect(subscriptionProfile(settings, 'deleted')).toBeUndefined();
    expect(subscriptionProfile(settings, '')).toBeUndefined();
  });

  it('blocks an unavailable, deleted or unresolved selection instead of falling back', () => {
    expect(modelSelectionProblem(settings, 'study', 'kimi')).toBe('');
    expect(modelSelectionProblem(settings, 'work', '')).toBe('');
    expect(modelSelectionProblem(settings, 'study', 'deleted')).toBe('missing-profile');
    expect(modelSelectionProblem(settings, 'study', null)).toBe('needs-choice');
    expect(modelSelectionProblem(undefined, 'study', 'kimi', { loading: true })).toBe('loading');
    expect(modelSelectionProblem(undefined, 'study', 'kimi', { failed: true })).toBe('load-failed');
  });

  it('uses the saved server choice for a restored draft instead of keeping a local override', () => {
    expect(resolveModelSelection(settings, 'study', {}, { study: true })).toBe('kimi');
    expect(resolveModelSelection({ ...settings, modelSelections: { work: null, study: null } }, 'study', {}, { study: true })).toBeNull();
    expect(resolveModelSelection({ ...settings, modelSelections: { work: null, study: { source: 'api' } } }, 'study', {}, { study: true })).toBe('');
    expect(resolveModelSelection(settings, 'study', { study: null }, {})).toBeNull();
    expect(resolveModelSelection(settings, 'study', { study: 'kimi' }, {})).toBe('kimi');
  });

  it('does not let a stale parallel save response replace the other identity in cache', () => {
    const current = { ...settings, modelSelections: { work: null, study: { source: 'kimi-code' as const, profileId: 'kimi' } } };
    const staleWorkResponse = { ...settings, modelSelections: { work: { source: 'api' as const }, study: null } };
    const merged = mergeModelSelectionResponse(current, staleWorkResponse, 'work');
    expect(merged.modelSelections).toEqual({ work: { source: 'api' }, study: { source: 'kimi-code', profileId: 'kimi' } });
    expect(merged.profiles).toEqual(settings.profiles);
  });
});
