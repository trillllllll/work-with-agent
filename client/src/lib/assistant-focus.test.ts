import { describe, expect, it } from 'vitest';
import type { Approval } from '../chat.js';
import { conversationTopic, pendingDecisions } from './assistant-focus.js';

const approval = (approvalId: string, patch: Partial<Approval> = {}) => ({ approvalId, toolName: 'task_batch', arguments: {}, status: 'pending', ...patch }) as Approval;

describe('assistant focus', () => {
  it('reads the current conversation title from the loaded list pages', () => {
    const pages = [{ items: [{ id: 'a', title: '其他会话' }] }, { items: [{ id: 'b', title: '  当前会话  ' }] }];
    expect(conversationTopic(pages, 'b')).toBe('当前会话');
  });

  it('falls back when the conversation is new, missing or untitled', () => {
    expect(conversationTopic(undefined, 'b')).toBeNull();
    expect(conversationTopic([{ items: [{ id: 'b', title: '当前会话' }] }], '')).toBeNull();
    expect(conversationTopic([{ items: [{ id: 'a', title: '其他会话' }] }], 'b')).toBeNull();
    expect(conversationTopic([{ items: [{ id: 'b', title: ' ' }] }], 'b')).toBeNull();
  });

  it('counts only approvals still waiting for a decision', () => {
    const pending = pendingDecisions([
      approval('open'),
      approval('done', { outcome: { status: 'succeeded' } as unknown as Approval['outcome'] }),
      approval('replaced', { supersededByApprovalId: 'open' }),
      approval('rejected', { status: 'rejected' }),
    ]);
    expect(pending.map((item) => item.approvalId)).toEqual(['open']);
  });
});
