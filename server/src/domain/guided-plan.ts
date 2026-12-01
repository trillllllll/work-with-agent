export type GuidedGoal = {
  nodeId: string;
  title: string;
  reason: 'prerequisite' | 'due' | 'unverified' | 'new' | 'training';
  intent: 'review' | 'new' | 'practice';
  blocksTitle?: string;
};
export type GuidedPlan = {
  goal: GuidedGoal | null;
  guidedUnit?: import('./learning-briefing.js').LearningBriefing['guidedUnit'];
  dueCount: number;
  weakPoint: string | null;
  pendingApprovals: number;
  pendingGrading: number;
  needsReview: number;
  checkpoint: { content: string; createdAt: string } | null;
};
