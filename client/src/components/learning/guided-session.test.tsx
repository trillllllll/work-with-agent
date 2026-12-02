import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { GuidedSession } from './GuidedSession.js';
import { GuidedReference } from './GuidedReference.js';
import * as figureMemory from './learning-figure-memory.js';
import { learningKey } from '@/lib/learning-api.js';
import type { GuidedUnitView } from '../../../../server/src/domain/guided-learning.js';
const scope = 'synthetic', id = 'guided-pulsar', mapId = 'topic';
const frozen = { id: 'question-1', versionId: 'version-1', nodeId: 'ack', type: 'single', prompt: '断开连接后恢复哪一个位置？', options: [{ id: 'A', text: '订阅确认位置' }, { id: 'B', text: '最后投递位置' }], difficulty: 'medium', source: { kind: 'model_example', label: '合成订阅' }, objective: '消费位置', archived: false };
const item = { id: 'item-1', sessionId: id, question: frozen, attempts: [], draft: { id: 'draft', activeAttemptId: 'a-1', revision: 1, attemptNo: 1, answer: 'B', submitted: false }, hints: [], solutionViewed: false };
const lease = { owned: true, acquire: vi.fn(), run: async <T,>(operation: () => Promise<T>) => operation() };
const unit = { phase: 'question', session: { id, mapId, items: [item], revision: 1 }, nodeId: 'ack', nodeTitle: '消息确认', goal: '判断订阅的恢复位置', endCondition: '独立处理一次断线', budgetMinutes: 8, remainingBudgetMs: 480000, item, lesson: null, lessonEventId: null, feedback: null } as unknown as GuidedUnitView;
function cached(current: GuidedUnitView) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(learningKey(scope, 'guided-unit', id), { value: current, offline: false });
  client.setQueryData(learningKey(scope, 'guided-current', mapId), { value: { unit: current }, offline: false });
  return client;
}
describe('native guided study view', () => {
  it('renders the restored choice in the original answer card without exposing a solution', () => {
    const html = renderToStaticMarkup(<QueryClientProvider client={cached(unit)}><GuidedSession scope={scope} sessionId={id} lease={lease} onBack={() => { }}/></QueryClientProvider>);
    expect(html).toContain('data-question-id="question-1"');
    expect(html.match(/type="radio"/g)).toHaveLength(2);
    expect(html).toContain('checked=""');
    expect(html).not.toContain('data-testid="guided-feedback"');
    expect(html).not.toContain('data-testid="practice-candidate"');
  });
  it('displays the lesson before exposing the answer card, even if the prior question is present', () => {
    const lesson = { ...unit, phase: 'lesson' as const, lesson: '先区分已投递与已确认。', lessonEventId: 'lesson-1' };
    const html = renderToStaticMarkup(<QueryClientProvider client={cached(lesson)}><GuidedSession scope={scope} sessionId={id} lease={lease} onBack={() => { }}/></QueryClientProvider>);
    expect(html).toContain('先区分已投递与已确认。');
    expect(html).not.toContain('data-testid="practice-question"');
  });
  it('opens both lesson viewports with the current workspace, map and artwork revision', () => {
    const client = cached({ ...unit, phase: 'lesson' });
    client.setQueryData(['learning-map', mapId, scope], { tree: [], figure: { svg: '<svg viewBox="0 0 20 20"/>', revision: 7 } });
    const memory = vi.spyOn(figureMemory, 'learningFigureMemory');
    try {
      renderToStaticMarkup(<QueryClientProvider client={client}><GuidedSession scope={scope} sessionId={id} lease={lease} onBack={() => { }}/></QueryClientProvider>);
      expect(memory).toHaveBeenCalledWith(scope, mapId, 7, 'inline');
      expect(memory).toHaveBeenCalledWith(scope, mapId, 7, 'fullscreen');
    } finally { memory.mockRestore(); }
  });
  it('keeps only material about the active knowledge point folded before submission', () => {
    const render = (nodeId: string) => renderToStaticMarkup(<QueryClientProvider client={cached(unit)}>
    <GuidedReference scope={scope} mapId={mapId} reference={{ kind: 'note', nodeId }}><p>笔记里的完整推理</p></GuidedReference>
  </QueryClientProvider>);
    expect(render('ack')).not.toContain('笔记里的完整推理');
    expect(render('unrelated')).toContain('笔记里的完整推理');
  });
});
