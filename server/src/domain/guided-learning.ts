import type { PracticeItemView, PracticeSessionView, PracticeAnswer, PracticeQuestionType } from './learning-practice.js';
export type GuidedFormat = PracticeQuestionType | 'rebuild' | 'coach';
export type GuidedIntent = 'new' | 'review' | 'practice';
export type GuidedPhase = 'lesson' | 'generating' | 'generation_failed' | 'question' | 'grading' | 'feedback' | 'paused' | 'finished';
export type GuidedAction = 'view_lesson' | 'continue' | 'pause' | 'resume' | 'finish' | 'retry_generation' | 'report_ambiguity' | 'report_gap';
export interface GuidedConfig {
  nodeId: string;
  nodeTitle: string;
  goal: string;
  goalScope?: 'node' | 'specific';
  endCondition: string;
  budgetMinutes: number;
  timeZone: string;
  intent: GuidedIntent;
  format: GuidedFormat;
  language?: string;
}
export interface GuidedFeedback {
  result: 'correct' | 'partial' | 'incorrect' | 'unresolved';
  explanation: string;
  answer: PracticeAnswer;
  diagnosis: string;
  exclusion?: 'ambiguous' | 'untaught';
}
export interface GuidedUnitView extends GuidedConfig {
  session: PracticeSessionView;
  phase: GuidedPhase;
  item: PracticeItemView | null;
  lesson: string | null;
  lessonEventId: string | null;
  feedback: GuidedFeedback | null;
  rounds: number;
  jobError: string | null;
  budgetReached: boolean;
  remainingBudgetMs: number;
}
