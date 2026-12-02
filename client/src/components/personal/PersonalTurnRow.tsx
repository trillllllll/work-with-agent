import { useEffect, useState, type ComponentProps } from 'react';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '@/i18n/index.js';
import { Button } from '@/components/ui/button.js';
import { ConversationMessage } from '@/components/chat/ConversationParts.js';
import { ApprovalCard } from '@/components/chat/ApprovalCard.js';
import { DecisionLayoutProvider } from '@/components/chat/decision-layout.js';
import { SourceLinks } from '@/components/chat/SourceLinks.js';
import { CitationContext } from '@/components/chat/citation-context.js';
import { MarkdownView } from '@/components/shared/MarkdownView.js';
import type { AssistantSource } from '../../../../server/src/domain/assistant-source.js';
import {
  approvalReasonKeys, canQuote, canRevoke, deadlinePassed, readActionBody, readDeadline, turnState,
  type ReadAction, type ReadGrant, type Turn,
} from './personal-contract.js';

// A model reply in a private timeline must not trigger remote image requests.
const privateMarkdown: ComponentProps<typeof MarkdownView>['components'] = {
  img: ({ alt }) => <span>{alt}</span>,
};

export function useExpired(deadline?: string) {
  const [, tick] = useState(0);
  useEffect(() => {
    const remaining = Date.parse(deadline ?? '') - Date.now();
    if (remaining > 0) {
      const timer = setTimeout(() => tick((n) => n + 1), remaining);
      return () => clearTimeout(timer);
    }
  }, [deadline]);
  return deadlinePassed(deadline);
}

function readScope(grant: ReadGrant, label: (key: string) => string) {
  const { operation } = grant;
  return operation.kind === 'branch' ? label('branch') : [
    operation.path, label('offset') + ' ' + operation.offset, label('length') + ' ' + operation.length,
  ].join(' · ');
}

export function PersonalTurnRow({
  row, v2, readOnly, acting, suggestRemember, actOnRead, onChoose, onOriginal, onQuote, onRemember, onSource,
}: {
  row: Turn;
  v2: boolean;
  readOnly: boolean;
  acting: boolean;
  suggestRemember: boolean;
  actOnRead: (row: Turn, action: ReadAction) => void;
  onChoose: (row: Turn) => void;
  onOriginal: (seq: number) => void;
  onQuote: (row: Turn) => void;
  onRemember: (row: Turn) => void;
  onSource: (row: Turn, source: AssistantSource) => void;
}) {
  const { t } = useTranslation('chat');
  const p = (key: string) => t('personal.' + key);
  const state = turnState(row);
  const deadline = readDeadline(row);
  const expired = useExpired(deadline);
  const expires = deadline && Number.isFinite(Date.parse(deadline))
    ? t('personal.expiresAt', { time: new Date(deadline).toLocaleString(intlLocale()) })
    : undefined;
  const grant = row.grant;
  const selectSource = (source: AssistantSource) => onSource(row, source);
  const chooseAction = { step: 'choose', choice: { cancel: true } } as const;
  const statusKey = ({
    queued: 'accepted', running: 'waiting', choosing: expired ? 'choiceExpired' : 'chooseDeviceHint',
    awaiting_approval: expired ? 'approvalExpired' : undefined, pending: 'waitingForDevice',
    waiting_device: 'waitingDevice', waiting_receipt: 'waitingReceipt', reconciling: 'reconciling',
    cancelled: 'cancelled', failed: 'failed',
  } as Record<string, string | undefined>)[state];
  const reasonKey = approvalReasonKeys[row.activity?.reasonCode ?? ''];
  const reason = reasonKey ? p(reasonKey) : row.error;
  const hasReceipt = row.kind === 'device' && canQuote(row);
  const sources = row.kind === 'device' && !hasReceipt ? [] : row.sources;

  return (
    <div className="assistant-turn" data-seq={row.seq} key={row.seq}>
      <ConversationMessage role="user">
        <span className="whitespace-pre-wrap break-words">{row.question}</span>
      </ConversationMessage>
      <ConversationMessage role="assistant" after={!!sources?.length && <div className="assistant-answer-footer">
        <SourceLinks sources={sources} onSelect={selectSource} />
      </div>}>
        {row.kind !== 'device' && row.kind !== 'memory' && row.answer && <CitationContext.Provider value={{ sources: row.sources ?? [], onSelect: selectSource }}>
          <MarkdownView content={row.answer} components={privateMarkdown} responsiveTables streaming={!v2 && state === 'running'} />
        </CitationContext.Provider>}
        {row.kind === 'memory' && row.answer && <p>{row.answer}</p>}
        {grant && (
          <div className="break-words">
            {state === 'awaiting_approval' && !expired && (
              <p>{t('personal.readApproval', { computer: grant.nodeName, project: grant.projectName })}</p>
            )}
            <p className="text-xs text-muted-foreground">
              {[grant.nodeName, grant.projectName, state === 'awaiting_approval' ? grant.projectRoot : undefined,
                readScope(grant, p), state === 'awaiting_approval' ? expires : undefined].filter(Boolean).join(' · ')}
            </p>
          </div>
        )}
        {hasReceipt && row.readResult && row.readResult !== row.answer && <p>{row.answer}</p>}
        {hasReceipt && <div data-testid="personal-read-receipt"
          className="whitespace-pre-wrap break-words font-mono text-sm">{row.readResult ?? row.answer}</div>}
        {reason && <p role="status">{reason}</p>}
        {statusKey && (!reason || !['cancelled', 'failed'].includes(state)) && reason !== p(statusKey) && (
          <p role="status">{p(statusKey)}</p>
        )}
        {v2 && state === 'choosing' && !!row.deviceChoices?.length && (
          <Button variant="outline" className="min-h-11" disabled={readOnly || acting || !readActionBody(row, chooseAction, v2)}
            onClick={() => onChoose(row)}>{p('chooseDevice')}</Button>
        )}
        {row.choices?.map((seq) => (
          <Button key={seq} variant="ghost" className="min-h-11" onClick={() => onOriginal(seq)}>
            {p('originals')} #{seq}
          </Button>
        ))}
        {suggestRemember && row.suggestRemember && (
          <Button variant="ghost" className="min-h-11" onClick={() => onRemember(row)}>{p('remember')}</Button>
        )}
        {v2 && state === 'reconciling' && (
          <Button variant="ghost" className="min-h-11" disabled={readOnly || acting}
            onClick={() => actOnRead(row, { step: 'finish' })}>{p('finishReconciliation')}</Button>
        )}
        {canRevoke(row) && (
          <>
            {canQuote(row) && <Button variant="ghost" className="min-h-11" onClick={() => onQuote(row)}>{p('quote')}</Button>}
            <Button variant="ghost" className="min-h-11"
              disabled={readOnly || acting || !readActionBody(row, { step: 'revoke' }, v2)}
              onClick={() => actOnRead(row, { step: 'revoke' })}>{p('revoke')}</Button>
          </>
        )}
      </ConversationMessage>
      {state === 'awaiting_approval' && grant?.approvalId && (!v2 || !grant.status || grant.status === 'offered' || grant.status === 'awaiting_approval') && (
        <DecisionLayoutProvider value>
          <ApprovalCard
            key={grant.approvalId + ':' + (grant.grantRevision ?? '')}
            title={p(grant.operation.kind)}
            approval={{ approvalId: grant.approvalId, status: 'pending', toolName: 'execute_personal_read',
              arguments: { [p('deviceLabel')]: grant.nodeName, [p('projectLabel')]: grant.projectName,
                [p('scopeLabel')]: readScope(grant, p), ...(expires && { [p('expiryLabel')]: expires }) } }}
            pending={readOnly || acting || !readActionBody(row, { step: 'decision', approve: true }, v2)}
            onApprove={() => actOnRead(row, { step: 'decision', approve: true })}
            onReject={() => actOnRead(row, { step: 'decision', approve: false })}
          />
        </DecisionLayoutProvider>
      )}
    </div>
  );
}
