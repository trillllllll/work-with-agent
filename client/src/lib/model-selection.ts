import type { ModelProfile, Settings } from './api.js';

export type AssistantIdentity = 'work' | 'study';
export type ModelSelectionProblem = '' | 'loading' | 'load-failed' | 'needs-choice' | 'missing-profile';

/** The selection the server saved for this identity. No saved record means the metered/identity default. */
export function savedModelSelection(settings: Settings | undefined, identity: AssistantIdentity): string {
  const selection = settings?.modelSelections?.[identity];
  return selection?.source === 'kimi-code' ? selection.profileId : '';
}

/** Only a saved Kimi Code profile may be sent as a subscription selection. */
export function subscriptionProfile(settings: Settings | undefined, profileId: string): ModelProfile | undefined {
  if (!profileId) return undefined;
  return settings?.profiles?.find(profile => profile.id === profileId && profile.source === 'kimi-code');
}

/**
 * Why the next message cannot be sent with the current model. An empty string means the
 * selection resolves to either an explicit subscription or the identity's generic default.
 */
export function modelSelectionProblem(
  settings: Settings | undefined,
  identity: AssistantIdentity,
  value: string | null,
  state: { loading?: boolean; failed?: boolean } = {},
): ModelSelectionProblem {
  if (value === null) return 'needs-choice';
  if (!settings) {
    if (state.loading) return 'loading';
    if (state.failed) return 'load-failed';
  }
  if (value && !subscriptionProfile(settings, value)) return 'missing-profile';
  return '';
}

/** The server record is authoritative, but a known saved selection always wins over a stale draft flag. */
export function initialSelectionForDraft(
  settings: Settings | undefined,
  identity: AssistantIdentity,
  refusedNeedsChoice: boolean | undefined,
): string | null | undefined {
  if (!refusedNeedsChoice) return undefined;
  const saved = savedModelSelection(settings, identity);
  return saved || null;
}
