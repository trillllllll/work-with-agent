import type { ModelMessage } from '../../agent.js';
import { clipTokens, messagesTokens } from '../../agent/context-budget.js';
import type { PersonalSourceRef } from '../sources.js';

export const sourceKey = (ref: PersonalSourceRef) =>
  JSON.stringify([ref.kind, ref.id, ref.kind === 'memory' ? ref.revision : null]);

export type ContextPart = {
  role?: 'user' | 'assistant';
  text: string;
  ref: PersonalSourceRef;
  dependencies?: readonly PersonalSourceRef[];
};
export type ContextDocument = {
  kind: 'recent' | 'quote' | 'original' | 'summary' | 'fact' | 'task-source';
  seq: number;
  quoted?: true;
  parts: ContextPart[];
};

export function createContextPacker(budget: number) {
  const sourceRefs: PersonalSourceRef[] = [];
  const sourceIndices = new Map<string, number>();
  let remaining = budget;
  let clipped = false;

  function add(document: ContextDocument, cap: number, allowExcerpt: boolean) {
    const limit = Math.min(remaining, cap);
    const { parts, ...metadata } = document;
    function render(selected: ContextPart[], isExcerpt = false) {
      const newRefs = new Map<string, { ref: PersonalSourceRef; index: number }>();
      function index(ref: PersonalSourceRef) {
        const key = sourceKey(ref);
        const existing = sourceIndices.get(key) ?? newRefs.get(key)?.index;
        if (existing !== undefined) return existing;
        const index = sourceRefs.length + newRefs.size + 1;
        newRefs.set(key, { ref, index });
        return index;
      }
      const body = selected.map(({ role, text, ref }) => ({ role, text, source: index(ref) }));
      // Register dependencies even when the model cannot cite them directly.
      for (const part of selected) for (const ref of part.dependencies ?? []) index(ref);
      const message: ModelMessage = {
        role: 'user',
        content: JSON.stringify({ ...metadata, parts: body, ...(isExcerpt && { clipped: true }) }),
      };
      return { message, refs: newRefs, tokens: messagesTokens([message]), parts: selected, clipped: isExcerpt };
    }

    let packed = render(parts);
    if (packed.tokens > limit) {
      clipped = true;
      if (!allowExcerpt) return undefined;
      const selected: ContextPart[] = [];
      for (const part of parts) {
        if (render([...selected, part], true).tokens <= limit) {
          selected.push(part);
          continue;
        }
        // Measure the serialized excerpt, including escaping and the clipping marker.
        const chars = Array.from(clipTokens(part.text, limit));
        let start = 0;
        let end = chars.length;
        while (start < end) {
          const mid = Math.ceil((start + end) / 2);
          const text = chars.slice(0, mid).join('');
          if (render([...selected, { ...part, text }], true).tokens <= limit) start = mid;
          else end = mid - 1;
        }
        const text = chars.slice(0, start).join('');
        if (text.trim()) selected.push({ ...part, text });
        break;
      }
      if (!selected.length) return undefined;
      packed = render(selected, true);
    }

    for (const [key, { ref, index }] of packed.refs) {
      sourceRefs.push(ref);
      sourceIndices.set(key, index);
    }
    remaining -= packed.tokens;
    return { message: packed.message, tokens: packed.tokens, parts: packed.parts, clipped: packed.clipped };
  }

  return { add, sourceRefs, get remaining() { return remaining; }, get clipped() { return clipped; } };
}
