import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n/index.js';
import { PersonalPage } from './PersonalPage.js';
import { PersonalTurnRow } from './PersonalTurnRow.js';
import {
  activityReadPlan, canQuote, collectActiveSeqs, contractPost, newerTurn, offlineTimeline, personalPath, readActionBody,
  scheduleInput, type TimelinePage, type Turn,
} from './personal-contract.js';

const row: Turn = {
  seq: 12, status: 'completed', kind: 'chat', question: 'Synthetic question', answer: 'Synthetic reply',
  choices: [], error: '', requestKey: 'fixture-request', createdAt: '2026-12-02T01:00:00.000Z',
};
const page: TimelinePage = { timelineId: 'fixture-line', rows: [], hasOlder: true, hasNewer: false, contractVersion: 2 };
const grant = {
  nodeName: 'Fixture Mac', projectName: 'Sample project', projectRoot: '/fixture/sample',
  operation: { kind: 'text', path: 'sample.md', offset: 12, length: 64 } as const,
  approvalId: 'fixture-grant', grantRevision: 7, expiresAt: '2031-01-01T00:01:00.000Z',
};
const at = Date.parse('2031-01-01T00:00:00.000Z');
const approval: Turn = {
  ...row, kind: 'device', status: 'awaiting_approval', answer: '', grant,
  taskId: 'fixture-task', activity: { state: 'awaiting_approval', revision: 4 },
};

describe('personal assistant contracts', () => {
  it('sends only versioned writes and allows historical receipt redaction', () => {
    expect(personalPath('/reads/12/decision', 'line & test')).toBe('/api/personal/reads/12/decision?line=line+%26+test');
    const action = { step: 'decision', approve: true } as const;
    expect(contractPost(readActionBody(approval, action, at))).toEqual({
      method: 'POST', body: '{"approvalId":"fixture-grant","grantRevision":7,"approve":true}',
      headers: { 'X-Dovun-Personal-Contract': '2' },
    });
    expect(readActionBody({ ...approval, activity: undefined }, action, at)).toBeNull();
    expect(readActionBody({ ...approval, status: 'completed', activity: undefined, answer: 'old receipt' }, { step: 'revoke' }, at)).toEqual({});
  });

  it('binds device choice to the wait, with separate cancellation and expiry', () => {
    const choice: Turn = { ...row, status: 'choosing', activity: {
      state: 'choosing', revision: 2, waitId: 'fixture-wait', expiresAt: grant.expiresAt,
    } };
    expect(readActionBody(choice, { step: 'choose', choice: { nodeId: 'fixture-node', locationId: 'fixture-loc' } }, at))
      .toEqual({ nodeId: 'fixture-node', locationId: 'fixture-loc', waitId: 'fixture-wait' });
    expect(readActionBody(choice, { step: 'choose', choice: { cancel: true } }, at))
      .toEqual({ cancel: true, waitId: 'fixture-wait' });
    expect(readActionBody({ ...choice, activity: undefined }, { step: 'choose', choice: { cancel: true } }, at)).toBeNull();
    expect(readActionBody(choice, { step: 'choose', choice: { cancel: true } }, Date.parse(grant.expiresAt))).toBeNull();
    expect(readActionBody(approval, { step: 'decision', approve: false }, Date.parse(grant.expiresAt))).toBeNull();
    expect(readActionBody({ ...approval, grant: { ...grant, grantRevision: undefined } }, { step: 'decision', approve: true }, at))
      .toBeNull();
  });

  it('paginates activity independently and point-reads a tracked row that disappeared', async () => {
    const first = { ...page, activeSeqs: [42, 41], activeBefore: 41 };
    const loadMore = vi.fn().mockResolvedValueOnce({ ...page, activeSeqs: [41, 12], activeBefore: 12 })
      .mockResolvedValueOnce({ ...page, activeSeqs: [4], activeBefore: null });
    const activity = await collectActiveSeqs(first, loadMore);
    expect([...activity]).toEqual([42, 41, 12, 4]);
    expect(loadMore.mock.calls).toEqual([[41], [12]]);
    const recent = { ...approval, seq: 42 };
    expect(activityReadPlan([recent], activity, [27]).pointReads).toEqual([41, 12, 4, 27]);
    expect(activityReadPlan([recent], new Set([42]), activity).pointReads).toEqual([41, 12, 4]);
  });

  it('keeps newer terminal projections over stale pages and removes invalid quotes', () => {
    const completed: Turn = { ...approval, status: 'completed', answer: 'Synthetic receipt',
      activity: { state: 'completed', revision: 6 } };
    const revoked: Turn = { ...completed, status: 'revoked', answer: '', sources: [], grant: undefined,
      activity: { state: 'cancelled', revision: 7, reasonCode: 'APPROVAL_REVOKED' } };
    expect(canQuote(completed)).toBe(true);
    expect(readActionBody(completed, { step: 'revoke' }, Date.parse(grant.expiresAt))).toEqual({
      approvalId: 'fixture-grant', grantRevision: 7,
    });
    expect(newerTurn(revoked, completed)).toBe(revoked);
    expect(newerTurn(revoked, { ...row, activity: undefined })).toBe(revoked);
    expect(canQuote(revoked)).toBe(false);
    const unknown: Turn = { ...completed, activity: { state: 'reconciling', revision: 8, reasonCode: 'APPROVAL_REVOKED' } };
    expect(readActionBody(unknown, { step: 'revoke' }, at)).toBeNull();
  });

  it('only persists opted-in plain chat and strips revision, activity and evidence fields', () => {
    const plain: Turn = { ...row, offlineReadable: true, taskId: 'fixture-task',
      activity: { state: 'completed', revision: 4 }, choices: [7] };
    const restricted: Turn = { ...plain, seq: 13, answer: 'Protected derived content',
      sources: [{ kind: 'personal_read', id: 'receipt-1', title: 'Synthetic receipt' }] };
    const device = { ...approval, seq: 14, status: 'completed', activity: undefined, offlineReadable: true };
    expect(offlineTimeline({ ...page, activeSeqs: [14], activeBefore: 14, rows: [plain, restricted, device] }))
      .toEqual({ timelineId: 'fixture-line', hasOlder: false, hasNewer: false, rows: [{ ...row, offlineReadable: true }] });
  });

  it('serializes a one-shot reminder and a recurring check with timezone and validates the interval', () => {
    const local = '2031-01-31T08:30';
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const firstAt = new Date(local).toISOString();
    expect(scheduleInput(local, tz, '', 1, 'remind', ' Fixture reminder ')).toEqual({
      firstAt, timeZone: tz, repeat: null, intent: { kind: 'remind', text: 'Fixture reminder' },
    });
    expect(scheduleInput(local, tz, 'month', 2, 'check', 'fixture check')).toEqual({
      firstAt, timeZone: tz, repeat: { unit: 'month', step: 2 }, intent: { kind: 'check', question: 'fixture check' },
    });
    expect(scheduleInput(local, tz, 'week', 1.5, 'check', 'fixture check')).toBeNull();
    expect(scheduleInput('', tz, '', 1, 'remind', 'fixture reminder')).toBeNull();
  });

  it('renders the negotiated timeline through the shared composer in both contracts', async () => {
    await i18n.changeLanguage('en');
    vi.stubGlobal('localStorage', { getItem: () => null });
    vi.stubGlobal('sessionStorage', { getItem: () => null });
    try {
      const render = (timeline: TimelinePage, mobile: boolean) => {
        const client = new QueryClient();
        client.setQueryData(['personal', 'fixture-scope', 'timeline'], timeline);
        return renderToStaticMarkup(<QueryClientProvider client={client}>
          <PersonalPage scope="fixture-scope" mobile={mobile} openNavigation={() => {}} />
        </QueryClientProvider>);
      };
      const waiting: Turn = { ...approval, status: 'pending', activity: { state: 'waiting_device', revision: 5 } };
      const v2 = render({ ...page, rows: [waiting], activeSeqs: [waiting.seq] }, true);
      expect(v2).toContain('data-testid="personal-assistant"');
      expect(v2).toContain('aria-label="Active requests"');
      expect(v2).toContain('Waiting for the computer to reconnect');
      expect(v2).toContain('data-testid="personal-tools"');
      const legacy = render({ ...page, contractVersion: undefined, rows: [row] }, false);
      expect(legacy).toContain(row.answer);
      expect(legacy).not.toContain('aria-label="Active requests"');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('renders the shared approval card and disables expired decisions before any click', async () => {
    await i18n.changeLanguage('en');
    const html = renderTurn(approval, at);
    expect(html).toContain('Fixture Mac');
    expect(html).toContain('/fixture/sample');
    expect(html).toContain('sample.md');
    expect(html).toContain('Valid until');
    expect(html).toContain('data-approval-id="fixture-grant"');
    expect(html).not.toMatch(/<button[^>]* disabled=""/);
    const expired = renderTurn(approval, Date.parse(grant.expiresAt));
    expect(expired).toContain('Read authorization has expired');
    expect(expired.match(/<button[^>]* disabled=""/g)).toHaveLength(2);
  });

  it('renders revoked and unknown together without a receipt or dangling source in Chinese', async () => {
    await i18n.changeLanguage('zh-CN');
    const html = renderTurn({ ...approval, grant: undefined, status: 'pending',
      activity: { state: 'reconciling', revision: 8, reasonCode: 'APPROVAL_REVOKED' } }, at);
    expect(html).toContain('读取授权已撤销');
    expect(html).toContain('执行结果待核实');
    expect(html).not.toContain('personal-read-receipt');
    expect(html).not.toContain('assistant-sources');
  });
});

function renderTurn(turn: Turn, now: number) {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    const noop = () => {};
    return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
      <PersonalTurnRow row={turn} readOnly={false} acting={false} suggestRemember={false}
        actOnRead={noop} onChoose={noop} onOriginal={noop} onQuote={noop} onRemember={noop} onSource={noop} />
    </QueryClientProvider>);
  } finally {
    clock.mockRestore();
  }
}
