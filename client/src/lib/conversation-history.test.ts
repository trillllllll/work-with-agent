import { describe, expect, it } from 'vitest';
import { pairToolMessages, type Approval, type ChatMessage } from '../chat.js';
import { applyOlderPage, applyWindow, conversationChangeRelevant, emptyHistory, loadedRows, mergeApprovals, pageToolPartners } from './conversation-history.js';

/** 300 synthetic turns; every 5th assistant row calls a tool. Mirrors the server's paging rules in memory. */
function conversation(turns = 300) {
  const rows: ChatMessage[] = [];
  for (let turn = 0; turn < turns; turn += 1) {
    rows.push({ id: `u${turn}`, role: 'user', content: `问题 ${turn}` });
    if (turn % 5 === 0) {
      rows.push({ id: `c${turn}`, role: 'assistant', content: '', toolCalls: JSON.stringify([{ id: `call-${turn}`, type: 'function', function: { name: 'list_tasks', arguments: '{}' } }]) });
      rows.push({ id: `t${turn}`, role: 'tool', content: '{"ok":true}', toolCallId: `call-${turn}` });
    }
    rows.push({ id: `a${turn}`, role: 'assistant', content: `回答 ${turn}` });
  }
  return rows;
}

function fakeServer(rows: ChatMessage[]) {
  const cursorOf = (index: number) => `cur-${index}`;
  const indexOf = (cursor: string) => Number(cursor.slice(4));
  const tail = (end: number, limit: number) => {
    let start = Math.max(0, end - limit);
    while (start > 0 && rows[start].role !== 'user') start -= 1;
    return { rows: rows.slice(start, end), startCursor: end > 0 ? cursorOf(start) : null, hasOlder: start > 0 };
  };
  return {
    requests: [] as string[],
    window(limit: number, from?: string | null) {
      this.requests.push(`window:${from ?? ''}`);
      if (from) { const start = indexOf(from); return { rows: rows.slice(start), history: { startCursor: from, hasOlder: start > 0 } }; }
      const page = tail(rows.length, limit);
      return { rows: page.rows, history: { startCursor: page.startCursor, hasOlder: page.hasOlder } };
    },
    history(before: string, limit: number) {
      this.requests.push(`history:${before}`);
      return tail(indexOf(before), limit);
    },
  };
}

describe('conversation history paging', () => {
  it('loads a bounded first window, pages back to the single oldest row, and reloads without gaps or duplicates', () => {
    const rows = conversation();
    const server = fakeServer(rows);
    const first = server.window(40);
    let state = applyWindow(emptyHistory(), 'c1', first.rows, first.history);
    expect(state.windowRows.length).toBeLessThanOrEqual(43);
    expect(state.hasOlder).toBe(true);

    let pages = 0;
    while (state.hasOlder) {
      pages += 1;
      expect(pages).toBeLessThan(50);
      const cursor = state.olderCursor!;
      const page = server.history(cursor, 40);
      state = applyOlderPage(state, cursor, page.rows, [], page);
      // A reload in between keeps the window start, so older pages stay contiguous.
      if (pages % 3 === 0) {
        const reload = server.window(40, state.windowCursor);
        state = applyWindow(state, 'c1', reload.rows, reload.history);
      }
    }
    const ids = loadedRows(state).map(row => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(rows.map(row => row.id));
    expect(ids[0]).toBe('u0');
    expect(server.requests.filter(item => item.startsWith('window:')).every(item => item === 'window:' || item === `window:${state.windowCursor}`)).toBe(true);
  });

  it('appends a new reply after a reload with the kept window start, without duplicating it', () => {
    const rows = conversation(60);
    const server = fakeServer(rows);
    const first = server.window(40);
    let state = applyWindow(emptyHistory(), 'c1', first.rows, first.history);
    const page = server.history(state.olderCursor!, 40);
    state = applyOlderPage(state, state.olderCursor!, page.rows, [], page);
    rows.push({ id: 'u-new', role: 'user', content: '新' }, { id: 'a-new', role: 'assistant', content: '新回答' });
    const reload = server.window(40, state.windowCursor);
    state = applyWindow(state, 'c1', reload.rows, reload.history);
    const ids = loadedRows(state).map(row => row.id);
    expect(ids).toEqual(rows.map(row => row.id).slice(rows.length - ids.length));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('drops older pages on reset, on another conversation, and for servers without paging', () => {
    let state = applyWindow(emptyHistory(), 'c1', [{ id: 'u5', role: 'user', content: '' }], { startCursor: 'cur-5', hasOlder: true });
    state = applyOlderPage(state, 'cur-5', [{ id: 'u0', role: 'user', content: '' }], [], { startCursor: 'cur-0', hasOlder: false });
    expect(state.olderRows).toHaveLength(1);
    expect(applyWindow(state, 'c1', [], { startCursor: 'cur-9', hasOlder: true, reset: true })).toMatchObject({ olderRows: [], windowCursor: 'cur-9', hasOlder: true });
    expect(applyWindow(state, 'c2', [], { startCursor: 'cur-1', hasOlder: false })).toMatchObject({ conversationId: 'c2', olderRows: [] });
    expect(applyWindow(state, 'c1', [], undefined)).toMatchObject({ olderRows: [], hasOlder: false });
  });

  it('stops paging when a page does not move the cursor', () => {
    const state = applyWindow(emptyHistory(), 'c1', [{ id: 'u1', role: 'user', content: '' }], { startCursor: 'cur-1', hasOlder: true });
    expect(applyOlderPage(state, 'cur-1', [], [], { startCursor: 'cur-1', hasOlder: true }).hasOlder).toBe(false);
    expect(applyOlderPage(state, 'cur-1', [], [], { startCursor: null, hasOlder: true }).hasOlder).toBe(false);
  });

  it('keeps a late tool row hidden until its assistant row loads, then pairs it', () => {
    const call: ChatMessage = { id: 'c1', role: 'assistant', content: '', toolCalls: JSON.stringify([{ id: 'call-1', type: 'function', function: { name: 'list_tasks', arguments: '{}' } }]) };
    const late: ChatMessage = { id: 't-late', role: 'tool', content: '{"ok":true}', toolCallId: 'call-1', pairedOutside: true };
    const windowView = pairToolMessages([{ id: 'u9', role: 'user', content: '' }, late]);
    expect(windowView.map(row => row.id)).toEqual(['u9']);
    const state = applyWindow(emptyHistory(), 'c1', [{ id: 'u9', role: 'user', content: '' }, late], { startCursor: 'cur-9', hasOlder: true });
    const page = [{ id: 'u1', role: 'user', content: '' } as ChatMessage, call];
    // Same call as useChat.loadOlder: the flagged row is still found by its call id.
    const paired = pairToolMessages([...page, ...pageToolPartners(loadedRows(state))]);
    const host = paired.find(row => row.id === 'c1');
    expect(host?.tools).toHaveLength(1);
    expect(paired.some(row => row.id === 't-late')).toBe(false);
  });

  it('merges approvals by id, preferring the newer read', () => {
    const a = (approvalId: string, status: string): Approval => ({ approvalId, toolName: 'task_batch', arguments: {}, status });
    expect(mergeApprovals([a('x', 'executed')], [a('x', 'pending'), a('old', 'executed')])).toEqual([a('old', 'executed'), a('x', 'executed')]);
  });
});

describe('workspace event relevance', () => {
  const current = { conversationId: 'conv-1', approvals: [{ approvalId: 'ap-1', proposalId: 'pr-1', toolName: 'task_batch', arguments: {} } as Approval] };
  const relevant = (event: unknown) => conversationChangeRelevant(JSON.stringify(event), current);

  it('ignores task edits, orchestration and other surfaces', () => {
    expect(relevant({ kind: 'applied', proposalId: 'pr-other', syncSeq: 9 })).toBe(false);
    expect(relevant({ kind: 'pending_approval', proposalId: 'pr-other' })).toBe(false);
    expect(relevant({ kind: 'orchestration', orchestrationId: 'o', taskId: 't', status: 'running' })).toBe(false);
    expect(relevant({ kind: 'worktrees', nodeId: 'n' })).toBe(false);
    expect(relevant({ kind: 'review', batchId: 'b' })).toBe(false);
    expect(relevant({ kind: 'resource.saved', materialId: 'm' })).toBe(false);
    expect(relevant({ kind: 'applied', conversationId: 'conv-2' })).toBe(false);
    expect(conversationChangeRelevant('{}', { conversationId: '', approvals: [] })).toBe(false);
  });

  it('keeps events for this conversation, its approvals and anything unknown', () => {
    expect(relevant({ kind: 'applied', proposalId: 'p', conversationId: 'conv-1' })).toBe(true);
    expect(relevant({ kind: 'pending_approval', approvalId: 'new', conversationId: 'conv-1' })).toBe(true);
    expect(relevant({ kind: 'proposal', approvalId: 'ap-1' })).toBe(true);
    expect(relevant({ kind: 'applied', proposalId: 'pr-1' })).toBe(true);
    expect(relevant({ kind: 'sync', syncSeq: 3 })).toBe(true);
    expect(relevant({ kind: 'something-new' })).toBe(true);
    expect(conversationChangeRelevant('not json', current)).toBe(true);
  });
});
