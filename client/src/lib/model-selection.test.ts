import { describe, expect, it } from 'vitest';
import type { Settings } from './api.js';
import { initialSelectionForDraft, modelSelectionProblem, savedModelSelection, subscriptionProfile } from './model-selection.js';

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

  it('lets a saved server choice replace an old draft that merely required a fresh choice', () => {
    expect(initialSelectionForDraft(settings, 'study', true)).toBe('kimi');
    expect(initialSelectionForDraft({ ...settings, modelSelections: { work: null, study: null } }, 'study', true)).toBeNull();
    expect(initialSelectionForDraft(settings, 'study', false)).toBeUndefined();
  });
});
