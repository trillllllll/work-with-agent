import type { ModelProfile, Settings } from './api.js';

export type AssistantIdentity = 'work' | 'study';
export type ModelSelectionProblem = '' | 'loading' | 'load-failed' | 'needs-choice' | 'missing-profile';

export type SelectionEdits = Partial<Record<AssistantIdentity, string | null>>;

/** The selection the server saved for this identity. No saved record means the metered/identity default. */
export function savedModelSelection(settings: Settings | undefined, identity: AssistantIdentity): string {
  const selection = settings?.modelSelections?.[identity];
  return selection?.source === 'kimi-code' ? selection.profileId : '';
}

/** Distinguishes an explicit saved generic choice from no saved record at all. */
export function hasSavedModelSelection(settings: Settings | undefined, identity: AssistantIdentity): boolean {
  return Boolean(settings?.modelSelections?.[identity]);
}

/**
 * Local edits exist only while a save is in flight or after it failed. A restored draft only keeps
 * its "choose again" marker while the server still has no saved choice for that identity.
 */
export function resolveModelSelection(
  settings: Settings | undefined,
  identity: AssistantIdentity,
  edits: SelectionEdits,
  pendingChoices: Partial<Record<AssistantIdentity, true>>,
): string | null {
  if (Object.prototype.hasOwnProperty.call(edits, identity)) return edits[identity]!;
  const saved = savedModelSelection(settings, identity);
  if (pendingChoices[identity] && !hasSavedModelSelection(settings, identity)) return null;
  return saved;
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

/**
 * Merge a save response by identity. A parallel save for the other assistant can finish out of
 * order; its older full snapshot must not replace the newer cached selection.
 */
export function mergeModelSelectionResponse(current: Settings | undefined, response: Settings, identity: AssistantIdentity): Settings {
  const currentSelections = current?.modelSelections ?? { work: null, study: null };
  const responseSelections = response.modelSelections ?? { work: null, study: null };
  return {
    ...(current ?? response),
    ...response,
    modelSelections: { ...currentSelections, [identity]: responseSelections[identity] ?? null },
  };
}
