export type GuidedNodeReviewView = {
  nodeId: string;
  mapId: string;
  title: string;
  /** Count of verified intervals, capped at the longest interval. */
  stage: number;
  dueDay: string | null;
  suggestedDueDay: string | null;
  manualDueDay: string | null;
  paused: boolean;
  revision: number;
  lastVerifiedDay: string | null;
  lastAttemptId: string | null;
  lastGradeId: string | null;
};
export type GuidedReviewPage = { items: GuidedNodeReviewView[] };
export type GuidedArtifactView = {
  id: string; title: string; reference: string; observedResult: string; createdAt: string;
};
export type GuidedSettlement = {
  sessionId: string;
  outcome: 'active' | 'partial' | 'completed';
  durationMinutes: null;
  submitted: number;
  pendingGrading: number;
  unresolved: number;
  preTeachingAttempts: number;
  trainingPassed: number;
  crossDayPassed: number;
  engineering: GuidedArtifactView[];
  blockers: string[];
  nextStep: string;
  saved: { attempts: number; artifacts: number };
};
