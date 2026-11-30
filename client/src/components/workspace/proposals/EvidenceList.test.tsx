import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EvidenceList } from './EvidenceList.js';

describe('chat evidence links', () => {
  it('renders a scoped, fingerprinted link and keeps a versioned link for old previews', () => {
    const hash = 'a'.repeat(64);
    const html = renderToStaticMarkup(<EvidenceList detail={{ evidenceSummaries: [
      { type: 'message', id: 'user-1', revision: 1, hash, topicId: 'list-2', excerpt: '合成短句' },
    ] }} />);
    expect(html).toContain(`href="/api/v1/knowledge/chat-evidence/message/user-1?revision=1&amp;hash=${hash}&amp;topicId=list-2"`);
    expect(html).toContain('查看依据原文');
    const old = renderToStaticMarkup(<EvidenceList detail={{}} fallbackEvidence={[{ type: 'material', id: 'auto-chat:old:0', revision: 2 }]} />);
    expect(old).toContain('href="/api/v1/knowledge/chat-evidence/material/auto-chat%3Aold%3A0?revision=2"');
  });
});
