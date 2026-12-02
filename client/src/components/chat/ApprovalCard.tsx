import { Surface } from '@/components/ui/surface.js';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Ellipsis, TriangleAlert } from 'lucide-react';
import { Badge } from '@/components/ui/badge.js';
import { ActionMenu, ActionMenuItem } from '@/components/ui/action-menu.js';
import { useDecisionLayout } from './decision-layout.js';
import type { Approval } from '@/chat.js';
import { api, toolLabels } from '@/lib/api.js';
import { usePlatformAction } from '@/lib/platform.js';
import { proposalHash } from '@/lib/proposals-view.js';
import { cn } from '@/lib/utils.js';
import { Button } from '@/components/ui/button.js';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible.js';

function formatValue(value: unknown): string {
  if (value == null) return String(value);
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function truncate(text: string, max = 80) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

export function ApprovalCard({ approval, pending, onApprove, onReject, title }: { approval: Approval; pending: boolean; onApprove: (id: string) => void; onReject: (id: string) => void; title?: string }) {
  const { t } = useTranslation('chat');
  const { run, busy } = usePlatformAction();
  const [open, setOpen] = useState(false);
  const decision = useDecisionLayout();
  const [menuOpen, setMenuOpen] = useState(false);
  const [paramsOpen, setParamsOpen] = useState(false);
  const entries = Object.entries(approval.arguments ?? {});
  const totalLength = JSON.stringify(approval.arguments ?? {}).length;
  const collapsible = entries.length > 3 || totalLength > 200;

  const params = (
    <dl className="mt-2 flex flex-col gap-1">
      {entries.map(([key, value]) => (
        <div key={key} className="flex items-baseline gap-2 text-[11px]">
          <dt className="shrink-0 font-mono text-muted-foreground">{key}</dt>
          <dd className="min-w-0 truncate font-mono" title={formatValue(value)}>{truncate(formatValue(value))}</dd>
        </div>
      ))}
      {!entries.length && <p className="text-[11px] text-muted-foreground">{t('approval.noParams')}</p>}
    </dl>
  );

  const preview = () => void run(async () => { const result = await api<{ proposalId?: string }>(`/api/agent/approvals/${approval.approvalId}/preview`, { method: 'POST', body: '{}' }); window.location.hash = result?.proposalId ? proposalHash(result.proposalId) : '/proposals?scope=all'; return result; }, t('approval.checkImpact'));
  const canPreview = !approval.toolName.startsWith('execute_');

  if (decision) return (
    <Surface as="section" tone="card" className="assistant-decision" aria-label={t('approval.needsDecision')} data-testid="assistant-decision" data-approval-id={approval.approvalId}>
      <Badge variant="outline" className="text-warning">{t('approval.needsDecision')}</Badge>
      <h3 className="assistant-decision-title">{title ?? toolLabels[approval.toolName] ?? approval.toolName}</h3>
      {approval.resultState === 'unreadable' && <p className="text-[12px] text-destructive">{t('approval.unreadableResult')}</p>}
      {/* Raw parameters stay one step away ("查看原始参数" in the reference). */}
      {paramsOpen && params}
      <div className="assistant-decision-actions">
        <Button disabled={pending} onClick={() => onApprove(approval.approvalId)}>{t('approval.approve')}</Button>
        <Button variant="outline" disabled={pending} onClick={() => onReject(approval.approvalId)}>{t('actions.reject')}</Button>
        <ActionMenu open={menuOpen} onOpenChange={setMenuOpen} trigger={<Button variant="ghost" size="icon" aria-label={t('approval.moreActions')}><Ellipsis /></Button>}>
          {canPreview && <ActionMenuItem disabled={busy || pending} onSelect={preview}>{t('approval.repreviewImpact')}</ActionMenuItem>}
          <ActionMenuItem onSelect={() => setParamsOpen((value) => !value)}>{paramsOpen ? t('approval.collapseParams') : t('approval.viewParams', { count: entries.length })}</ActionMenuItem>
        </ActionMenu>
      </div>
    </Surface>
  );

  return (
    <Surface as="div" tone="subtle" className="rounded-xl border-warning-border bg-warning-bg/75 p-3">
      <div className="flex items-center gap-2">
        <TriangleAlert className="size-3.5 shrink-0 text-warning" />
        <span className="text-[11px] font-bold tracking-[0.06em] text-warning uppercase">{t('approval.needsReview')}</span>
      </div>
      <strong className="mt-1.5 block text-[13px] font-semibold">{title ?? toolLabels[approval.toolName] ?? approval.toolName}</strong>
      {approval.resultState === 'unreadable' && <p className="mt-1.5 text-[12px] text-destructive">{t('approval.unreadableResult')}</p>}
      {collapsible ? (
        <Collapsible open={open} onOpenChange={setOpen}>
          <CollapsibleTrigger className="mt-1.5 flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground">
            <ChevronDown className={cn('size-3.5 transition-transform', open && 'rotate-180')} />
            {open ? t('approval.collapseParams') : t('approval.viewParams', { count: entries.length })}
          </CollapsibleTrigger>
          <CollapsibleContent>{params}</CollapsibleContent>
        </Collapsible>
      ) : (
        params
      )}
      {canPreview && <Button className="mt-3" size="sm" variant="outline" disabled={busy || pending} onClick={preview}>{t('approval.repreview')}</Button>}
      <div className="mt-3 flex justify-end gap-2 max-md:grid max-md:w-full max-md:grid-cols-2">
        <Button variant="outline" size="sm" disabled={pending} onClick={() => onReject(approval.approvalId)}>{t('actions.reject')}</Button>
        <Button size="sm" disabled={pending} onClick={() => onApprove(approval.approvalId)}>{t('approval.approve')}</Button>
      </div>
    </Surface>
  );
}
