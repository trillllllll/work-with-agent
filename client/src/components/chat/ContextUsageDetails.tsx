import { useTranslation } from 'react-i18next';
import { ChevronDown } from 'lucide-react';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { settingsHash } from '@/components/settings/settings-categories.js';
import { shownContextUsage, tokenPercent, usageLevel, windowPercent, type ContextUsage } from '@/lib/context-usage.js';
import { cn } from '@/lib/utils.js';

const colors = { messages: '#3478df', toolResults: '#bf6ac0', tools: '#e07743', system: '#10a37f', skills: '#d49b16', manual: '#b279cc', work: '#d76b96', summary: '#597c45' };
const levelText = { normal: 'text-muted-foreground', high: 'text-warning', full: 'text-destructive' } as const;

type ContextUsageProps = { stats: ContextUsage | null; preview?: ContextUsage | null; busy?: boolean; onNavigate?: () => void };

export function ContextUsageDetails({ stats, preview, busy, onNavigate }: ContextUsageProps) {
  const { t } = useTranslation('chat');
  const number = (value: number | null | undefined) => typeof value === 'number' ? value.toLocaleString() : t('usage.unknown');
  const shown = shownContextUsage(stats, preview, busy);
  const isPreview = shown?.kind === 'preview';
  const isRough = shown?.kind === 'rough';
  const capacity = shown?.contextWindow ?? null;
  const percent = shown ? windowPercent(shown) : null;
  const level = usageLevel(percent);
  const scale = shown ? Math.max(isRough ? 0 : capacity ?? 0, shown.estimatedInputTokens) : 0;
  // Rough composition is shown against what was actually counted; free space and limit warnings
  // wait for a full estimate or recorded run stats.
  const share = (tokens: number) => tokenPercent(tokens, isRough ? shown?.estimatedInputTokens ?? 0 : capacity ?? shown?.estimatedInputTokens ?? 0);
  const totals = busy ? stats : stats?.kind === 'preview' ? null : stats;
  const aggregate = totals?.totals;
  const receiptCoverage = aggregate && typeof aggregate.usageReceipts === 'number' ? t('usage.receiptCoverage', { reported: aggregate.usageReceipts, total: aggregate.requests }) : null;
  const fieldCoverage = (reported: number | undefined) => aggregate && typeof reported === 'number' ? t('usage.fieldCoverage', { reported, total: aggregate.requests }) : null;
  return <div data-testid="context-usage-popover" aria-label={t('usage.title')}>
    <div className="mb-1 flex items-center justify-between gap-3"><h3 className="text-sm font-medium">{t('usage.title')}</h3><span className={cn('text-sm tabular-nums', levelText[level])} data-testid="context-usage-total">{shown ? `≈ ${number(shown.estimatedInputTokens)}${capacity ? ` / ${number(capacity)}` : ''}` : busy ? '…' : '—'}</span></div>
    {!shown ? <p className="py-3 text-xs leading-relaxed text-muted-foreground">{t(busy ? 'usage.estimating' : 'usage.empty')}</p> : <>
      <p className="mb-3 text-[11px] text-muted-foreground">{isRough ? t('usage.rough') : isPreview ? t('usage.preview') : t('usage.latest', { round: shown.round + 1 })}{percent !== null && <> · <span className={levelText[level]}>{t('usage.ofWindow', { percent: percent.toFixed(1) })}</span></>}</p>
      <div className="mb-3 flex h-2 w-full overflow-hidden rounded-full bg-muted" role="img" aria-label={capacity && !isRough ? t('usage.compositionWindow') : t('usage.composition')}>
        {shown.categories.filter(c => c.tokens > 0).map(c => <span key={c.id} style={{ width: `${Number(tokenPercent(c.tokens, scale))}%`, background: colors[c.id] }} title={`${t(`usage.categories.${c.id}`)}: ${number(c.tokens)} token`} />)}
      </div>
      <div className="space-y-1.5 text-xs">
        {shown.categories.filter(c => c.tokens > 0).map(c => <div key={c.id} className="grid grid-cols-[minmax(0,1fr)_auto_48px] items-center gap-3">
          <span className="flex min-w-0 items-center gap-2"><span className="size-2.5 shrink-0 rounded-[3px]" style={{ background: colors[c.id] }} /><span className="truncate">{t(`usage.categories.${c.id}`)}</span></span>
          <span className="tabular-nums text-muted-foreground">≈ {number(c.tokens)}</span><span className="text-right tabular-nums">{share(c.tokens)}%</span>
        </div>)}
        {capacity && !isRough && <div className="grid grid-cols-[minmax(0,1fr)_auto_48px] items-center gap-3" data-testid="context-usage-free">
          <span className="flex min-w-0 items-center gap-2"><span className="size-2.5 shrink-0 rounded-[3px] bg-muted ring-1 ring-border" /><span className="truncate">{t('usage.free')}</span></span>
          <span className="tabular-nums text-muted-foreground">≈ {number(Math.max(0, capacity - shown.estimatedInputTokens))}</span><span className="text-right tabular-nums">{share(Math.max(0, capacity - shown.estimatedInputTokens))}%</span>
        </div>}
      </div>
      <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground">{capacity ? t('usage.estimateHintWindow') : <>{t('usage.estimateHint')} <a className="font-medium text-brand-link underline-offset-4 hover:underline" href={`#${settingsHash('model')}`} onClick={onNavigate}>{t('usage.setWindow')}</a></>}</p>
      {isRough && <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{t('usage.roughHint')}</p>}
      {isPreview && <p className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{t(busy ? 'usage.submittedPreviewHint' : 'usage.previewHint')}</p>}
      {/* A rough estimate omits system instructions, tools and attachments, so free space and limit warnings would overstate headroom; only a full estimate or recorded run stats may show them. */}
      {!isRough && level !== 'normal' && <p className={cn('mt-2 text-xs', levelText[level])}>{level === 'full' ? t('usage.windowFull') : t('usage.windowHigh')}</p>}
      {shown.historyOverBudget && <p className="mt-2 text-xs text-warning">{t('usage.overBudget')}</p>}
      <Disclosure className="mt-3 border-t pt-2">
        <DisclosureTrigger className="flex items-center gap-1 py-1 text-xs"><ChevronDown className="size-3.5" />{t('usage.toolDetails', { count: shown.tools.length })}</DisclosureTrigger>
        <div className="mt-2 max-h-36 space-y-1 overflow-y-auto pr-1 text-[11px]">
          {[...shown.tools].sort((a, b) => b.tokens - a.tokens).map(tool => <div className="flex items-start justify-between gap-3" key={tool.name}><span className="min-w-0 break-all font-mono">{tool.name}</span><span className="shrink-0 tabular-nums text-muted-foreground">≈ {number(tool.tokens)}</span></div>)}
        </div>
      </Disclosure>
      {totals && aggregate && <div className="mt-3 border-t pt-3 text-xs">
        <p className="mb-2 font-medium">{isPreview ? t('usage.lastRunTotals', { count: aggregate.requests }) : t('usage.runTotals', { count: aggregate.requests })}</p>
        <dl className="grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 text-muted-foreground">
          {isPreview && <><dt>{t('usage.lastRequest', { round: totals.round + 1 })}</dt><dd className="text-right tabular-nums">≈ {number(totals.estimatedInputTokens)}</dd></>}
          {aggregate.input ? <>
            <dt>{t('usage.cumulativeInput')}{receiptCoverage && <span className="ml-1 text-[10px]">{receiptCoverage}</span>}</dt><dd className="text-right tabular-nums">≈ {number(aggregate.input.preferredTokens)}</dd>
            <dt>{t('usage.actualInput')}</dt><dd className="text-right tabular-nums">{number(aggregate.input.actualTokens)}</dd>
            <dt>{t('usage.estimatedInputGap')}</dt><dd className="text-right tabular-nums">≈ {number(aggregate.input.estimatedGapTokens)}</dd>
          </> : <><dt>{t('usage.actualInput')}</dt><dd className="text-right tabular-nums">{number(aggregate.actualInputTokens)}</dd></>}
          {aggregate.output ? <>
            <dt>{t('usage.cumulativeOutput')}</dt><dd className="text-right tabular-nums">≈ {number(aggregate.output.preferredTokens)}</dd>
            <dt>{t('usage.actualOutput')}</dt><dd className="text-right tabular-nums">{number(aggregate.output.actualTokens)}</dd>
            <dt>{t('usage.estimatedOutputGap')}</dt><dd className="text-right tabular-nums">≈ {number(aggregate.output.estimatedGapTokens)}</dd>
          </> : <><dt>{t('usage.actualOutput')}</dt><dd className="text-right tabular-nums">{number(aggregate.actualOutputTokens)}</dd></>}
          <dt>{t('usage.cached')}{fieldCoverage(aggregate.cachedInputReports) && <span className="ml-1 text-[10px]">{fieldCoverage(aggregate.cachedInputReports)}</span>}</dt><dd className="text-right tabular-nums">{number(aggregate.cachedInputTokens)}</dd>
          {typeof aggregate.reasoningOutputReports === 'number' && <><dt>{t('usage.reasoning')}{fieldCoverage(aggregate.reasoningOutputReports) && <span className="ml-1 text-[10px]">{fieldCoverage(aggregate.reasoningOutputReports)}</span>}</dt><dd className="text-right tabular-nums">{number(aggregate.reasoningOutputTokens)}</dd></>}
          <dt>{t('usage.estimatedTotal')}</dt><dd className="text-right tabular-nums">≈ {number(aggregate.estimatedInputTokens)}</dd>
          {typeof aggregate.toolActions === 'number' && <>
            <dt>{t('usage.toolActions')}</dt><dd className="text-right tabular-nums">{number(aggregate.toolActions)}</dd>
            <dt>{t('usage.firstToolResults')}</dt><dd className="text-right tabular-nums">≈ {number(aggregate.firstToolResultTokens)}</dd>
            <dt>{t('usage.repeatToolResults')}</dt><dd className="text-right tabular-nums">≈ {number(aggregate.repeatToolResultTokens)}</dd>
          </>}
          <dt>{t('usage.summaries')}</dt><dd className="text-right tabular-nums">{totals.summaryCalls.length}</dd>
        </dl>
        {!aggregate.usageComplete && <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">{t('usage.partial')}</p>}
      </div>}
    </>}
  </div>;
}
