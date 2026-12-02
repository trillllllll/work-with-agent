import { describe, expect, it, vi } from 'vitest';
import type { ModelAdapter, ModelMessage } from '../../agent.js';
import { messagesTokens } from '../../agent/context-budget.js';
import type { PersonalSourceRef } from '../sources.js';
import {
  assertPersonalContextCurrent, buildPersonalContext,
  type BackgroundContextInput, type ContextOutput, type ContextTaskSource, type ContextTurn,
  type ForegroundContextInput, type PersonalContextReads,
} from './index.js';

const scope = { ownerId: 'owner-synthetic', workspaceId: 'workspace-synthetic', timelineId: 'line-synthetic' };
const before = '2026-12-02T10:00:00.000Z';
const cutoff = '2026-12-02T10:01:00.000Z';
const later = '2026-12-02T10:02:00.000Z';
const current = '甲七刚才指什么？';
const foreground: ForegroundContextInput = { mode: 'foreground', scope, originSeq: 20, cutoffAt: cutoff };
const conversation = (seq: number): PersonalSourceRef => ({ kind: 'conversation', id: String(seq) });
const receipt = (seq: number): PersonalSourceRef => ({ kind: 'personal_read', id: String(seq) });
const fact = (id: string, revision = 1) => ({ kind: 'memory' as const, id, revision });
const answer = (content: string, dependencies: PersonalSourceRef[] = [], visibleAt = before) =>
  ({ content, visibleAt, dependencies });
const turn = (seq: number, question: string, overrides: Partial<ContextTurn> = {}): ContextTurn =>
  ({ scope, seq, visibleAt: before, kind: 'chat', status: 'completed', question, ...overrides });

const unexpected = () => { throw new Error('unexpected read'); };
function fixture() {
  return {
    readTimeline: vi.fn<PersonalContextReads['readTimeline']>().mockResolvedValue({ scope, contextAfterSeq: 0 }),
    readOrigin: vi.fn<PersonalContextReads['readOrigin']>().mockResolvedValue(turn(20, current, { visibleAt: cutoff })),
    readRecent: vi.fn<PersonalContextReads['readRecent']>().mockResolvedValue([]),
    readQuote: vi.fn<PersonalContextReads['readQuote']>().mockImplementation(unexpected),
    readOlder: vi.fn<PersonalContextReads['readOlder']>().mockResolvedValue([]),
    readFacts: vi.fn<PersonalContextReads['readFacts']>().mockResolvedValue([]),
    readTaskGoal: vi.fn<PersonalContextReads['readTaskGoal']>().mockImplementation(unexpected),
    readTaskSources: vi.fn<PersonalContextReads['readTaskSources']>().mockImplementation(unexpected),
    sourcesStillCurrent: vi.fn<PersonalContextReads['sourcesStillCurrent']>().mockResolvedValue(true),
  };
}

type Entry = { role?: string; text: string; source: number };
type Document = { kind: string; seq: number; quoted?: true; parts: Entry[]; clipped?: boolean };
const documents = (context: ContextOutput): Document[] =>
  context.messages.slice(1, -1).map(({ content }) => JSON.parse(String(content)));
const bodies = (context: ContextOutput) => documents(context).flatMap((x) => x.parts.map((p) => p.text));
const documentCost = (context: ContextOutput, kind: string) =>
  messagesTokens(context.messages.slice(1, -1).filter(({ content }) => JSON.parse(String(content)).kind === kind));
const payload = (context: ContextOutput) => JSON.stringify(context.messages);

function modelFixture() {
  const requests: Array<{ messages: ModelMessage[]; includeTools: boolean | undefined; tools: unknown; identity: string | undefined }> = [];
  const stream: ModelAdapter['stream'] = async function* (messages, _signal, includeTools, tools, identity) {
    requests.push({ messages, includeTools, tools, identity });
    yield { text: '合成模型回复' };
  };
  return { stream, requests };
}

describe('personal foreground context', () => {
  it('sends verbatim turns on both sides of a topic change in sequence, with the actual request last', async () => {
    const reads = {
      ...fixture(),
      trustedInstructions: '可信应用说明',
    };
    const first = '  样例甲编号为甲七。\n保留换行和空格。  ';
    const second = '换个话题，样例乙的纸张颜色是蓝色。';
    reads.readRecent.mockResolvedValue([
      turn(19, second, { status: 'running', answer: answer('禁止泄漏的流式前缀') }),
      turn(18, first, { answer: answer('好的，[1](#source-1)我记下了甲七。') }),
    ]);
    const context = await buildPersonalContext(foreground, reads);
    const model = modelFixture();
    await assertPersonalContextCurrent(foreground, context, reads);
    for await (const _delta of model.stream(context.messages, undefined, false, [], 'personal')) { /* consume */ }

    expect(model.requests).toEqual([{ messages: context.messages, includeTools: false, tools: [], identity: 'personal' }]);
    expect(context.messages.map(({ role }) => role)).toEqual(['system', 'user', 'user', 'user']);
    expect(context.messages[0].content).toContain('可信应用说明');
    expect(context.messages[0].content).not.toContain('样例甲');
    expect(context.messages.at(-1)).toEqual({ role: 'user', content: current });
    expect(context.messages.filter(({ content }) => content === current)).toHaveLength(1);
    expect(context.recentSeqs).toEqual([18, 19]);
    expect(documents(context).map(({ parts }) => parts.map(({ role, text }) => [role, text]))).toEqual([
      [['user', first], ['assistant', '好的，我记下了甲七。']],
      [['user', second]],
    ]);
    expect(reads.readRecent).toHaveBeenCalledWith({ scope, cutoffAt: cutoff, afterSeq: 0, beforeSeq: 20, limit: 12 });
    expect(reads.readOlder).toHaveBeenCalledWith(expect.objectContaining({ beforeSeq: 18, question: current }));
    expect(context.evidence.estimatedTokens).toBe(messagesTokens(context.messages));
  });

  it('excludes foreign, late, retired, and device data while retaining the accepted historical questions', async () => {
    const reads = fixture();
    const retired = fact('retired', 2);
    const active = fact('active', 3);
    reads.readTimeline.mockResolvedValue({ scope, contextAfterSeq: 3 });
    reads.readRecent.mockResolvedValue([
      turn(20, 'origin duplicate'), turn(21, 'newer question'),
      turn(19, 'foreign owner', { scope: { ...scope, ownerId: 'other' } }),
      turn(18, 'foreign workspace', { scope: { ...scope, workspaceId: 'other' } }),
      turn(17, 'foreign line', { scope: { ...scope, timelineId: 'other' } }),
      turn(16, 'late question', { visibleAt: later }),
      turn(15, 'device request', { kind: 'device', answer: answer('raw receipt') }),
      turn(14, 'chat once depended on a device', { answer: answer('copied receipt', [receipt(12)]) }),
      turn(13, 'question with late answer', { answer: answer('published too late', [], later) }),
      turn(12, 'question with revoked fact', { answer: answer('leaked retired fact', [retired]) }),
      turn(11, 'question with a dead device', { answer: answer('leaked from revoked grant', [receipt(10)]) }),
      turn(10, 'failed chat', { status: 'failed', answer: answer('failed partial output') }),
      turn(9, 'question with active fact', { answer: { ...answer('valid dependent answer', [active], cutoff), visibleAtCutoff: true } }),
      turn(8, 'same-time accepted question', { visibleAt: cutoff, answer: answer('unproven same-time answer', [], cutoff) }),
      turn(3, 'at retirement boundary'), turn(1, 'before retirement'),
    ]);
    reads.sourcesStillCurrent.mockImplementation(async (_input, refs) =>
      !refs.some((ref) => ref.id === retired.id || (ref.kind === 'personal_read' && ref.id === '10')));
    const context = await buildPersonalContext(foreground, reads);
    expect(context.recentSeqs).toEqual([8, 9, 10, 11, 12, 13, 14]);
    expect(bodies(context)).toEqual([
      'same-time accepted question', 'question with active fact', 'valid dependent answer', 'failed chat', 'question with a dead device',
      'question with revoked fact', 'question with late answer', 'chat once depended on a device',
    ]);
    expect(context.sourceRefs).toContainEqual(active);
    expect(context.sourceRefs).not.toContainEqual(retired);
    expect(context.sourceRefs.every((ref) => ref.kind !== 'personal_read')).toBe(true);
  });

  it('retains at most twelve recent turns, including separately accepted identical questions', async () => {
    const reads = fixture();
    reads.readRecent.mockResolvedValue(Array.from({ length: 19 }, (_, i) => turn(i + 1, '重复原话')));
    const context = await buildPersonalContext(foreground, reads);
    expect(context.recentSeqs).toEqual(Array.from({ length: 12 }, (_, i) => i + 8));
    expect(bodies(context)).toEqual(Array.from({ length: 12 }, () => '重复原话'));
  });

  it('clips an oversized nearest turn without skipping it or changing stored text', async () => {
    const reads = fixture();
    const original = ('前文🙂"\\\n').repeat(9000);
    reads.readRecent.mockResolvedValue([turn(18, 'older short'), turn(19, original)]);
    const context = await buildPersonalContext(foreground, reads);
    const [doc] = documents(context);
    expect(context.recentSeqs).toEqual([19]);
    expect(doc).toMatchObject({ kind: 'recent', seq: 19, clipped: true });
    expect(original.startsWith(doc.parts[0].text)).toBe(true);
    expect(doc.parts[0].text).not.toBe(original);
    expect(documentCost(context, 'recent')).toBeLessThanOrEqual(4000);
    expect(context.evidence.clipped).toBe(true);
    expect((await reads.readRecent.mock.results[0].value)[1].question).toBe(original);
  });

  it('cites a selected recent turn only once and bounds a separately quoted device result', async () => {
    const reads = fixture();
    const selected = turn(19, '用户明确引用的原话', { answer: answer('引用中的原答案') });
    reads.readRecent.mockResolvedValue([selected]);
    reads.readQuote.mockResolvedValue(selected);
    const context = await buildPersonalContext({ ...foreground, quoteSeq: 19 }, reads);
    const [doc] = documents(context);
    expect(doc).toMatchObject({ kind: 'recent', seq: 19, quoted: true });
    expect(bodies(context)).toEqual([selected.question, '引用中的原答案']);
    expect(context.sourceRefs).toEqual([conversation(19)]);

    reads.readQuote.mockResolvedValue(turn(10, '批准的设备请求', {
      kind: 'device', answer: answer('合成回执'.repeat(2000)),
    }));
    const quoted = await buildPersonalContext({ ...foreground, quoteSeq: 10 }, reads);
    expect(quoted.recentSeqs).toEqual([19]);
    expect(documents(quoted).find(({ kind }) => kind === 'quote')).toMatchObject({ seq: 10, clipped: true });
    expect(documentCost(quoted, 'quote')).toBeLessThanOrEqual(1000);
    expect(quoted.sourceRefs.filter((ref) => ref.kind === 'personal_read')).toEqual([receipt(10)]);
  });

  it('rejects a wrong-line, future, or revoked explicit quote', async () => {
    const reads = fixture();
    const input = { ...foreground, quoteSeq: 10 };
    reads.readQuote.mockResolvedValue(turn(10, 'foreign quote', { scope: { ...scope, timelineId: 'other' } }));
    await expect(buildPersonalContext(input, reads)).rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_QUOTE_UNAVAILABLE' });
    reads.readQuote.mockResolvedValue(turn(10, 'late quote', { visibleAt: later }));
    await expect(buildPersonalContext(input, reads)).rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_QUOTE_UNAVAILABLE' });
    reads.readQuote.mockResolvedValue(turn(10, 'revoked computer data', { kind: 'device', answer: answer('withheld receipt') }));
    reads.sourcesStillCurrent.mockImplementation(async (_input, refs) => refs.every((ref) => ref.kind !== 'personal_read'));
    await expect(buildPersonalContext(input, reads)).rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_QUOTE_UNAVAILABLE' });
  });

  it('does not duplicate a recently quoted question when the explicit quote permits a device-derived answer', async () => {
    const reads = fixture();
    const selected = turn(19, '近期问过的设备结果', { answer: answer('合成设备正文'.repeat(2000), [receipt(12)]) });
    reads.readRecent.mockResolvedValue([selected]);
    reads.readQuote.mockResolvedValue(selected);
    const context = await buildPersonalContext({ ...foreground, quoteSeq: 19 }, reads);
    expect(context.recentSeqs).toEqual([19]);
    expect(documents(context).map(({ kind }) => kind)).toEqual(['recent', 'quote']);
    expect(bodies(context).filter((text) => text === selected.question)).toHaveLength(1);
    expect(documentCost(context, 'quote')).toBeLessThanOrEqual(1_000);
    expect(context.sourceRefs).toEqual([conversation(19), receipt(12)]);

    reads.sourcesStillCurrent.mockImplementation(async (_input, refs) => refs.every((ref) => ref.kind !== 'personal_read'));
    const afterRevoke = await buildPersonalContext({ ...foreground, quoteSeq: 19 }, reads);
    expect(bodies(afterRevoke)).toEqual([selected.question]);
    expect(afterRevoke.sourceRefs).toEqual([conversation(19)]);
  });

  it('keeps the recent window consecutive when an older quote needs a reserved excerpt', async () => {
    const reads = fixture();
    const selected = turn(18, '引用对象'.repeat(2_000));
    reads.readRecent.mockResolvedValue([turn(19, '最近原话'.repeat(900)), selected, turn(17, '更早的短句')]);
    reads.readQuote.mockResolvedValue(selected);
    const context = await buildPersonalContext({ ...foreground, quoteSeq: 18 }, reads);
    // The selected next-nearest turn can occupy the end of the recent window once.
    expect(context.recentSeqs).toEqual([18, 19]);
    expect(documents(context)[0]).toMatchObject({ kind: 'recent', seq: 18, quoted: true, clipped: true });
    expect(context.sourceRefs.filter((ref) => ref.id === '18')).toEqual([conversation(18)]);

    reads.readRecent.mockResolvedValue([turn(19, '最近原话'.repeat(2_000)), selected, turn(17, '更早的短句')]);
    const separate = await buildPersonalContext({ ...foreground, quoteSeq: 18 }, reads);
    expect(separate.recentSeqs).toEqual([19]);
    expect(documents(separate).map(({ kind, seq }) => [kind, seq])).toEqual([['recent', 19], ['quote', 18]]);
  });

  it('checks summary spans and sources, and deduplicates facts and old texts across independent reads', async () => {
    const reads = fixture();
    const active = fact('fact-current', 2);
    const obsolete = fact('fact-current', 1);
    reads.readTimeline.mockResolvedValue({ scope, contextAfterSeq: 4 });
    reads.readRecent.mockResolvedValue([turn(19, 'ＡＢＣ   原话')]);
    const summary = { scope, kind: 'summary' as const, seq: 14, firstSeq: 11, visibleAt: before, dependencies: [] };
    reads.readOlder.mockResolvedValue([
      { ...summary, firstSeq: 4, content: 'summary from before retirement' },
      { ...summary, seq: 19, content: 'summary overlaps recent' },
      { ...summary, dependencies: [conversation(19)], content: 'summary reached into recent' },
      { ...summary, dependencies: [obsolete], content: 'summary with obsolete fact' },
      { ...summary, dependencies: [active], content: '更早话题补充摘要' },
      turn(14, 'same indexed source as summary'),
      turn(12, 'ABC 原话'),
      turn(11, '更早原文', { answer: answer('更早原文') }),
    ]);
    reads.readFacts.mockResolvedValue([
      { scope, seq: 2, visibleAt: before, ref: obsolete, content: 'obsolete version' },
      { scope, seq: 2, visibleAt: before, ref: active, content: '仍有效的独立记忆' },
      { scope, seq: 3, visibleAt: before, ref: active, content: 'duplicate ID with different body' },
      { scope, seq: 5, visibleAt: before, ref: fact('duplicate-text'), content: '仍有效的独立记忆' },
      { scope, seq: 6, visibleAt: later, ref: fact('future-version'), content: 'not yet available' },
      { scope: { ...scope, workspaceId: 'other' }, seq: 7, visibleAt: before, ref: fact('foreign'), content: 'foreign' },
    ]);
    reads.sourcesStillCurrent.mockImplementation(async (_input, refs) =>
      !refs.some((ref) => ref.kind === 'memory' && ref.id === obsolete.id && ref.revision === obsolete.revision));
    const context = await buildPersonalContext(foreground, reads);
    expect(bodies(context)).toEqual(['ＡＢＣ   原话', '仍有效的独立记忆', '更早话题补充摘要', '更早原文']);
    expect(context.sourceRefs.filter((ref) => ref.kind === 'memory')).toEqual([active]);
    expect(reads.readFacts).toHaveBeenCalledWith(expect.objectContaining({ scope, cutoffAt: cutoff, beforeSeq: 20, afterSeq: 0, audience: 'personal' }));
  });

  it('bounds older lookup by the accepted origin and protection floor when recent is empty', async () => {
    const reads = fixture();
    reads.readTimeline.mockResolvedValue({ scope, contextAfterSeq: 10 });
    reads.readOlder.mockResolvedValue([turn(9, 'before floor'), turn(20, 'current origin'), turn(16, 'valid older text')]);
    const context = await buildPersonalContext(foreground, reads);
    expect(reads.readOlder).toHaveBeenCalledWith(expect.objectContaining({ scope, cutoffAt: cutoff, afterSeq: 10, beforeSeq: 20 }));
    expect(context.recentSeqs).toEqual([]);
    expect(bodies(context)).toEqual(['valid older text']);
  });

  it('accounts for each serialized section and shrinks optional data before recent turns on a small model', async () => {
    const reads = fixture();
    const recentText = '近期原话'.repeat(40);
    reads.readRecent.mockResolvedValue([turn(19, recentText)]);
    reads.readFacts.mockResolvedValue([
      { scope, seq: 1, visibleAt: before, ref: fact('sample-a'), content: '事实'.repeat(290) },
      { scope, seq: 2, visibleAt: before, ref: fact('sample-b'), content: '记忆'.repeat(290) },
    ]);
    reads.readOlder.mockResolvedValue([turn(8, '旧原文'.repeat(300)), turn(7, '早原文'.repeat(300))]);
    const normal = await buildPersonalContext(foreground, reads);
    expect(normal.evidence.budgetTokens).toBe(16_000);
    expect(documentCost(normal, 'fact')).toBeLessThanOrEqual(800);
    expect(documentCost(normal, 'original')).toBeLessThanOrEqual(1500);
    expect(documents(normal).map(({ kind }) => kind)).toEqual(['recent', 'fact', 'original']);
    const smaller = await buildPersonalContext(foreground, { ...reads, modelWindowTokens: 1424 });
    expect(smaller.evidence).toMatchObject({ budgetTokens: 400, clipped: true });
    expect(smaller.evidence.estimatedTokens).toBeLessThanOrEqual(400);
    expect(bodies(smaller)).toEqual([recentText]);
    reads.readRecent.mockClear();
    await expect(buildPersonalContext(foreground, { ...reads, modelWindowTokens: 1050 }))
      .rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_TOO_LARGE' });
    expect(reads.readRecent).not.toHaveBeenCalled();
  });

  it('fails closed when source access changes during packing or just before submit', async () => {
    const reads = fixture();
    reads.readRecent.mockResolvedValue([turn(19, '材料一'), turn(18, '材料二')]);
    reads.sourcesStillCurrent.mockImplementation(async (_input, refs) => refs.length < 2);
    await expect(buildPersonalContext(foreground, reads)).rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_CHANGED' });
    reads.sourcesStillCurrent.mockResolvedValue(true);
    const context = await buildPersonalContext(foreground, reads);
    await expect(assertPersonalContextCurrent(foreground, context, reads)).resolves.toBeUndefined();
    reads.sourcesStillCurrent.mockResolvedValue(false);
    await expect(assertPersonalContextCurrent(foreground, context, reads)).rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_CHANGED' });
  });
});

const action = { approvalId: 'grant-synthetic', grantRevision: 4, dispatchKey: 'dispatch-synthetic', jobId: 'job-synthetic' };
const taskId = 'task-synthetic';
const goal = { kind: 'turn' as const, originSeq: 20 };
const background: BackgroundContextInput = {
  mode: 'background', scope,
  event: {
    version: 1, scope, id: 'receipt-event', kind: 'device.receipt', acceptedAt: cutoff,
    payload: { taskId, originSeq: 20, dispatchKey: action.dispatchKey, jobId: action.jobId, receiptId: action.jobId },
  },
  checkpoint: {
    version: 1, scope, taskId, originSeq: 20, rootEventId: 'accepted-event', goalRef: goal, action,
    sourceRefs: [conversation(8), conversation(9), receipt(20), fact('task-fact', 2)],
  },
};
const taskSource = (seq: number, content: string, overrides: Partial<ContextTaskSource> = {}): ContextTaskSource =>
  ({ scope, taskId, seq, visibleAt: before, ref: conversation(seq), content, dependencies: [], ...overrides });

describe('personal background context', () => {
  it('gives the model only the pinned task goal, permitted originals, and its bound receipt', async () => {
    const reads = fixture();
    reads.readTaskGoal.mockResolvedValue({ scope, taskId, ref: goal, visibleAt: before, content: '原任务：查合成目录的分支' });
    reads.readTaskSources.mockResolvedValue([
      taskSource(21, '另一个新话题'),
      taskSource(9, '同一来源但属于别的任务', { taskId: 'another-task' }),
      taskSource(9, '引用了未固定的新原话', { dependencies: [conversation(21)] }),
      taskSource(8, '固定在原任务的历史原话'),
      taskSource(20, '其他授权的回执', { ref: receipt(20), action: { ...action, grantRevision: 3 } }),
      taskSource(20, '另一个 job 回执', { ref: receipt(20), action: { ...action, jobId: 'another-job' } }),
      taskSource(20, '晚于本事件公开的回执', { ref: receipt(20), action, visibleAt: later }),
      taskSource(20, '合成设备回执', { ref: receipt(20), action, visibleAt: cutoff }),
      taskSource(3, '未固定版本的事实', { ref: fact('task-fact', 1) }),
      taskSource(3, '已固定版本的事实', { ref: fact('task-fact', 2) }),
    ]);
    const context = await buildPersonalContext(background, reads);
    const model = modelFixture();
    for await (const _delta of model.stream(context.messages, undefined, false, [], 'personal')) { /* consume */ }
    expect(model.requests[0].messages.at(-1)?.content).toBe('原任务：查合成目录的分支');
    expect(bodies(context)).toEqual(['固定在原任务的历史原话', '合成设备回执', '已固定版本的事实']);
    expect(context.recentSeqs).toEqual([]);
    expect(reads.readTaskSources).toHaveBeenCalledWith(expect.objectContaining({ input: background, refs: background.checkpoint.sourceRefs, cutoffAt: cutoff }));
    for (const read of [reads.readTimeline, reads.readOrigin, reads.readRecent, reads.readQuote, reads.readOlder, reads.readFacts])
      expect(read).not.toHaveBeenCalled();

    reads.sourcesStillCurrent.mockImplementation(async (_input, refs) => refs.every((ref) => ref.kind !== 'personal_read'));
    const afterRevoke = await buildPersonalContext(background, reads);
    expect(payload(afterRevoke)).not.toContain('合成设备回执');
    expect(afterRevoke.sourceRefs).not.toContainEqual(receipt(20));
  });

  it('rejects a different scope, task or dispatch before loading the goal', async () => {
    const reads = fixture();
    if (background.event.kind !== 'device.receipt') throw new Error('fixture must have a receipt event');
    for (const patch of [
      { scope: { ...scope, workspaceId: 'other' } },
      { payload: { ...background.event.payload, taskId: 'other-task' } },
      { payload: { ...background.event.payload, dispatchKey: 'other-dispatch' } },
    ]) {
      await expect(buildPersonalContext({ ...background, event: { ...background.event, ...patch } }, reads))
        .rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_UNAVAILABLE' });
    }
    expect(reads.readTaskGoal).not.toHaveBeenCalled();
  });

  it('loads the pinned schedule revision even when no origin sequence exists', async () => {
    const reads = fixture();
    const scheduleRef = { kind: 'schedule' as const, scheduleId: 'schedule-synthetic', scheduleRevision: 2 };
    const input: BackgroundContextInput = {
      mode: 'background', scope,
      event: {
        version: 1, scope, id: 'schedule-event', kind: 'schedule.due', acceptedAt: cutoff,
        payload: { scheduleId: scheduleRef.scheduleId, scheduleRevision: scheduleRef.scheduleRevision, dueAt: cutoff },
      },
      checkpoint: {
        version: 1, scope, taskId, goalRef: scheduleRef, rootEventId: 'schedule-event', originSeq: null, action: null, sourceRefs: [],
      },
    };
    reads.readTaskGoal.mockResolvedValue({ scope, taskId, ref: scheduleRef, visibleAt: before, content: '固化定时目标' });
    const context = await buildPersonalContext(input, reads);
    expect(context.messages.at(-1)).toEqual({ role: 'user', content: '固化定时目标' });
    expect(reads.readTaskSources).not.toHaveBeenCalled();
    reads.readTaskGoal.mockResolvedValue({ scope, taskId, ref: { ...scheduleRef, scheduleRevision: 3 }, visibleAt: before, content: '后续改写' });
    await expect(buildPersonalContext(input, reads)).rejects.toMatchObject({ code: 'PERSONAL_CONTEXT_UNAVAILABLE' });
  });
});
