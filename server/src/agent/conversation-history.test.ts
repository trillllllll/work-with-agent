import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prisma } from '../infrastructure/prisma.js';
import { AgentService } from '../agent.js';
import { app } from '../app.js';
import ownerRequest from '../test-auth.js';
import { decodeHistoryCursor, encodeHistoryCursor, HISTORY_WINDOW_MAX, parseHistoryLimit } from './conversation-history.js';

/**
 * Synthetic 320-turn conversation. Each turn is user → assistant; every 5th turn
 * the assistant calls a tool, so the turn is user → assistant(call) → tool → assistant.
 * Every 7th turn shares one timestamp across its rows, so order there depends on the id tiebreak.
 * One tool row for turn 10 arrives at the very end (an approval decided much later).
 */
const TURNS = 320;
const base = Date.UTC(2026, 0, 1);
const at = (ms: number) => new Date(base + ms).toISOString();
const pad = (n: number) => String(n).padStart(4, '0');

type Seeded = { id: string; role: 'user' | 'assistant' | 'tool'; content: string; createdAt: string; toolCalls?: string; toolCallId?: string };

function seedRows(conversationId: string) {
  const rows: Seeded[] = [];
  for (let turn = 0; turn < TURNS; turn += 1) {
    const time = turn * 1000;
    const tied = turn % 7 === 0;
    const stamp = (step: number) => at(tied ? time : time + step);
    const id = (suffix: string) => `${conversationId}-t${pad(turn)}-${suffix}`;
    rows.push({ id: id('a'), role: 'user', content: `问题 ${turn}`, createdAt: stamp(0) });
    if (turn % 5 === 0) {
      rows.push({ id: id('b'), role: 'assistant', content: '', createdAt: stamp(1), toolCalls: JSON.stringify([{ id: `call-${turn}`, type: 'function', function: { name: 'list_tasks', arguments: '{}' } }]) });
      if (turn !== 10) rows.push({ id: id('c'), role: 'tool', content: '{"ok":true}', createdAt: stamp(2), toolCallId: `call-${turn}` });
    }
    rows.push({ id: id('d'), role: 'assistant', content: `回答 ${turn}`, createdAt: stamp(3) });
  }
  rows.push({ id: `${conversationId}-z-late`, role: 'tool', content: '{"ok":true}', createdAt: at(TURNS * 1000 + 5), toolCallId: 'call-10' });
  return rows;
}

const batchResult = (assistantMessageId: string, toolCallId: string) => JSON.stringify({ schemaVersion: 1, kind: 'task_batch', preview: {}, toolCallId, assistantMessageId });

describe('assistant conversation history paging (320 synthetic turns)', () => {
  const agent = new AgentService();
  let conversationId = '';
  let seeded: Seeded[] = [];
  const approvalIds = { oldDecided: '', oldPending: '', orphan: '' };

  beforeAll(async () => {
    const conversation = await prisma.conversation.create({ data: { identityId: 'work', createdAt: at(0), updatedAt: at(0) } });
    conversationId = conversation.id;
    seeded = seedRows(conversationId);
    await prisma.message.createMany({ data: seeded.map(row => ({ ...row, conversationId, status: 'completed' as const })) });
    const old = at(30_000);
    const make = (status: 'executed' | 'pending', result: string) => prisma.approval.create({ data: { conversationId, toolName: 'task_batch', arguments: '{}', status, result, createdAt: old, updatedAt: old } });
    approvalIds.oldDecided = (await make('executed', batchResult(`${conversationId}-t0030-b`, 'call-30'))).id;
    approvalIds.oldPending = (await make('pending', batchResult(`${conversationId}-t0020-b`, 'call-20'))).id;
    approvalIds.orphan = (await make('executed', batchResult(`${conversationId}-missing`, 'call-missing'))).id;
  });

  afterAll(async () => {
    await prisma.approval.deleteMany({ where: { conversationId } });
    await prisma.conversation.delete({ where: { id: conversationId } });
  });

  const ordered = () => [...seeded].sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(row => row.id);

  it('keeps the no-query snapshot complete for existing callers', async () => {
    const full = await agent.snapshot(conversationId);
    expect(full.messages.map(m => m.id)).toEqual(ordered());
    expect(full.approvals).toHaveLength(3);
    expect('history' in full).toBe(false);
    const http = await ownerRequest(app).get(`/api/conversations/${conversationId}/snapshot`);
    expect(http.status).toBe(200);
    expect(http.body.data.messages).toHaveLength(seeded.length);
  });

  it('bounds the first window, starts it on a user turn and pages back to the oldest row without gaps or duplicates', async () => {
    const first = await agent.snapshot(conversationId, { limit: 40 });
    expect(first.messages.length).toBeGreaterThanOrEqual(40);
    expect(first.messages.length).toBeLessThanOrEqual(40 + 4);
    expect(first.messages[0].role).toBe('user');
    expect(first.history.hasOlder).toBe(true);

    const pages: string[][] = [first.messages.map(m => m.id)];
    let cursor = first.history.startCursor;
    let hasOlder = first.history.hasOlder;
    let requests = 0;
    while (hasOlder) {
      requests += 1;
      expect(requests).toBeLessThan(100);
      const page = await agent.history(conversationId, decodeHistoryCursor(cursor), 40);
      expect(page.messages.length).toBeGreaterThan(0);
      expect(page.messages.length).toBeLessThanOrEqual(40 + 4);
      expect(page.messages[0].role).toBe('user');
      expect(page.startCursor).not.toBe(cursor);
      pages.unshift(page.messages.map(m => m.id));
      cursor = page.startCursor;
      hasOlder = page.hasOlder;
    }
    const union = pages.flat();
    expect(new Set(union).size).toBe(union.length);
    expect(union).toEqual(ordered());
    expect(union[0]).toBe(`${conversationId}-t0000-a`);
  });

  it('marks the late tool row as paired outside the window and leaves old decided approvals to their page', async () => {
    const first = await agent.snapshot(conversationId, { limit: 40 });
    const late = first.messages.find(m => m.id === `${conversationId}-z-late`);
    expect(late).toMatchObject({ pairedOutside: true });
    const windowApprovals = first.approvals.map(a => a.id).sort();
    expect(windowApprovals).toEqual([approvalIds.oldPending, approvalIds.orphan].sort());

    // Walk back to the page that holds turn 30's call: its approval arrives there.
    let cursor = first.history.startCursor;
    let found = false;
    for (let i = 0; i < 100 && cursor && !found; i += 1) {
      const page = await agent.history(conversationId, decodeHistoryCursor(cursor), 40);
      if (page.messages.some(m => m.id === `${conversationId}-t0030-b`)) {
        expect(page.approvals.map(a => a.id)).toContain(approvalIds.oldDecided);
        found = true;
      } else {
        expect(page.approvals.map(a => a.id)).not.toContain(approvalIds.oldDecided);
      }
      cursor = page.hasOlder ? page.startCursor : null;
    }
    expect(found).toBe(true);
  });

  it('reloads from the client window start without gaps, and resets once the range exceeds its bound', async () => {
    const first = await agent.snapshot(conversationId, { limit: 40 });
    const older = await agent.history(conversationId, decodeHistoryCursor(first.history.startCursor), 40);
    const from = decodeHistoryCursor(older.startCursor);

    const extra = { id: `${conversationId}-z-new`, conversationId, role: 'user' as const, content: '新问题', status: 'completed' as const, createdAt: at(TURNS * 1000 + 10) };
    await prisma.message.create({ data: extra });
    try {
      const reload = await agent.snapshot(conversationId, { limit: 40, from });
      const ids = reload.messages.map(m => m.id);
      expect(ids).toEqual([...older.messages, ...first.messages].map(m => m.id).concat(extra.id));
      expect(reload.history.startCursor).toBe(older.startCursor);
      expect(reload.history.reset).toBeUndefined();
    } finally { await prisma.message.delete({ where: { id: extra.id } }); }

    const oldest = ordered()[0];
    const all = await prisma.message.findUniqueOrThrow({ where: { id: oldest } });
    expect(seeded.length).toBeGreaterThan(HISTORY_WINDOW_MAX);
    const reset = await agent.snapshot(conversationId, { limit: 40, from: { createdAt: all.createdAt, id: all.id } });
    expect(reset.history.reset).toBe(true);
    expect(reset.messages.length).toBeLessThanOrEqual(44);
  });

  it('keeps watermarks and run contexts bounded to the window', async () => {
    const first = await agent.snapshot(conversationId, { limit: 40 });
    expect(Object.keys(first.watermarks).length).toBeLessThanOrEqual(first.messages.length);
  });

  it('serves paging over HTTP and rejects bad cursors and limits with 400', async () => {
    const first = await ownerRequest(app).get(`/api/conversations/${conversationId}/snapshot?limit=40`);
    expect(first.status).toBe(200);
    expect(first.body.data.history.hasOlder).toBe(true);
    const page = await ownerRequest(app).get(`/api/conversations/${conversationId}/history?before=${first.body.data.history.startCursor}&limit=40`);
    expect(page.status).toBe(200);
    expect(page.body.data.messages.length).toBeGreaterThan(0);

    const badCursor = await ownerRequest(app).get(`/api/conversations/${conversationId}/history?before=not%20a%20cursor`);
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.code).toBe('INVALID_CURSOR');
    const missingCursor = await ownerRequest(app).get(`/api/conversations/${conversationId}/history`);
    expect(missingCursor.status).toBe(400);
    const badLimit = await ownerRequest(app).get(`/api/conversations/${conversationId}/snapshot?limit=0`);
    expect(badLimit.status).toBe(400);
    expect(badLimit.body.code).toBe('INVALID_LIMIT');
    const missing = await ownerRequest(app).get(`/api/conversations/does-not-exist/history?before=${encodeHistoryCursor({ createdAt: at(0), id: 'x' })}`);
    expect(missing.status).toBe(404);
  });

  it('parses limits and round-trips cursors', () => {
    expect(parseHistoryLimit(undefined)).toBe(40);
    expect(parseHistoryLimit('200')).toBe(200);
    expect(() => parseHistoryLimit('201')).toThrow();
    expect(() => parseHistoryLimit('-1')).toThrow();
    const cursor = { createdAt: at(5), id: 'abc' };
    expect(decodeHistoryCursor(encodeHistoryCursor(cursor))).toEqual(cursor);
    expect(() => decodeHistoryCursor(Buffer.from('{"a":1}').toString('base64url'))).toThrow();
  });
});
