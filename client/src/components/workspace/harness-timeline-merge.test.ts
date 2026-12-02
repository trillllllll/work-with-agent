import { describe, expect, it } from 'vitest';
import type { HarnessMessage, HarnessView } from '../../../../server/src/node-agent/harness-protocol.js';
import { groupTurns, mergeTurns, type Turn } from './HarnessTimeline.js';

const answer = (id: string, turnId: string, text = '相同正文'): HarnessMessage =>
  ({ id, turnId, role: 'assistant', text, phase: 'final_answer' });
const view = (messages: HarnessMessage[]): HarnessView => ({ messages, turn: null, approvals: [], error: null });
const texts = (turns: Turn[]) => turns.flatMap((turn) => turn.rows.flatMap((row) =>
  row.kind === 'message' && row.item.role === 'assistant' ? [row.item.text] : []));

describe('harness timeline merge', () => {
  it('shows one body when live and history agree on the assistant item id', () => {
    const history = view([answer('msg-answer#0', 'turn-1')]);
    const live = view([answer('msg-answer#0', 'turn-1')]);
    expect(texts(mergeTurns(groupTurns(history), groupTurns(live)))).toEqual(['相同正文']);
  });

  it('keeps identical text from different turns and different parts', () => {
    const history = view([
      answer('msg-first#0', 'turn-1'),
      answer('msg-second#0', 'turn-2'),
      answer('msg-second#1', 'turn-2'),
    ]);
    expect(texts(groupTurns(history))).toEqual(['相同正文', '相同正文', '相同正文']);
  });

  it('keeps DSH committed text when a replay still holds the stream for that same item', () => {
    const first = { ...answer('dsh:native-prompt-1:1:0#0', 'native-prompt-1'), streaming: false };
    const second = { ...answer('dsh:native-prompt-2:2:0#0', 'native-prompt-2'), streaming: false };
    const history = view([first, second]);
    const live = view([first, { ...second, text: '相同', streaming: true }]);
    const merged = mergeTurns(groupTurns(history), groupTurns(live), true);
    expect(merged.map((turn) => turn.id)).toEqual([first.turnId, second.turnId]);
    expect(texts(merged)).toEqual(['相同正文', '相同正文']);
  });
});
