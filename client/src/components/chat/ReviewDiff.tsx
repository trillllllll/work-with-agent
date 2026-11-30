import { legacyEvidence } from '@/lib/proposal-fields.js';
import { ChatEvidenceLink } from '../workspace/ChatEvidenceLink.js';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Archive, Ban, ChevronDown, ChevronUp, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import type { AppReviewEntity, AppReviewField } from '../../../../server/src/domain/task-batch-types.js';
import { diffCounts, diffTree, isLongField, referenceTitle, scheduleText, textSegments, valueKind, type DiffNode, type DiffOp, type DiffTone } from './review-diff.js';

const FOLD_LIMIT = 3;
const opIcon = { create: Plus, update: Pencil, delete: Trash2, restore: RotateCcw, archive: Archive, retire: Ban } satisfies Record<DiffOp, unknown>;

function OpTag({ op, tone }: { op: DiffOp; tone: DiffTone }) {
  const { t } = useTranslation('chat');
  const Icon = opIcon[op];
  return <span className="review-op" data-op={op}><Icon size={12} aria-hidden="true" />{t(`review.op.${tone}.${op}`)}</span>;
}

export function ReviewDiffCounts({ entities }: { entities: AppReviewEntity[] }) {
  const { t } = useTranslation('chat');
  const counts = diffCounts(entities);
  const parts = [
    counts.create ? t('review.count.create', { count: counts.create }) : '',
    counts.update ? t('review.count.update', { count: counts.update }) : '',
    counts.delete ? t('review.count.delete', { count: counts.delete }) : '',
    counts.other ? t('review.count.other', { count: counts.other }) : '',
    counts.fields ? t('review.count.fields', { count: counts.fields }) : '',
  ].filter(Boolean);
  if (!parts.length) return null;
  return <p className="review-counts" data-testid="review-counts">{parts.join(' · ')}</p>;
}

function useValueText(entities: AppReviewEntity[]) {
  const { t } = useTranslation('chat');
  return (field: AppReviewField, side: 'before' | 'after') => {
    const value = side === 'before' ? field.before : field.after;
    const text = side === 'before' ? field.beforeText : field.afterText;
    if (field.key === 'parentId' || field.key === 'topicId' || field.key === 'folderId') {
      if (valueKind(value) !== 'value') return field.key === 'parentId' ? t('review.diff.topLevel') : field.key === 'topicId' ? t('review.diff.inbox') : t('review.diff.rootFolder');
      const ref = referenceTitle(entities, value, side);
      if (ref) return ref.created ? t('review.diff.createdRef', { title: ref.title }) : ref.title;
      return field.key === 'parentId' ? t('review.diff.existingTask') : field.key === 'topicId' ? t('review.diff.existingList') : t('review.diff.existingFolder');
    }
    return scheduleText(field.key, value, text);
  };
}

function Value({ field, side, text, reference }: { field: AppReviewField; side: 'before' | 'after'; text: string; reference: boolean }) {
  const { t } = useTranslation('chat');
  const kind = reference ? 'value' : valueKind(side === 'before' ? field.before : field.after);
  const shown = kind === 'unset' ? t('review.diff.unset') : kind === 'cleared' ? (side === 'after' ? t('review.diff.cleared') : t('review.diff.empty')) : text;
  return <span className="review-value" data-side={side} data-kind={kind}>{shown}</span>;
}

function LongValue({ field, mode, before, after }: { field: AppReviewField; mode: 'both' | 'before' | 'after'; before: string; after: string }) {
  const { t } = useTranslation('chat');
  const [open, setOpen] = useState(false);
  const clamp = open ? '' : ' review-clamp';
  const toggle = <Button variant="plain" size="bare" type="button" className="review-link" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? t('review.diff.collapseText') : t('review.diff.expandText')}{open ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}</Button>;
  if (mode !== 'both') {
    const side = mode;
    const kind = valueKind(side === 'before' ? field.before : field.after);
    if (kind !== 'value') return <Value field={field} side={side} text="" reference={false} />;
    return <div className="review-long"><span className={`review-long-text${clamp}`} data-side={side}>{side === 'before' ? before : after}</span>{toggle}</div>;
  }
  const leftKind = valueKind(field.before);
  const rightKind = valueKind(field.after);
  const parts = textSegments(leftKind === 'value' ? before : '', rightKind === 'value' ? after : '');
  return (
    <div className="review-long">
      <div className="review-long-line">
        <span className="review-long-tag" aria-hidden="true">{t('review.diff.wasTag')}</span>
        {leftKind === 'value'
          ? <span className={`review-long-text${clamp}`} data-side="before"><span className="sr-only">{t('review.diff.srBefore')}</span>{parts.prefix}<mark>{parts.was}</mark>{parts.suffix}</span>
          : <Value field={field} side="before" text="" reference={false} />}
      </div>
      <div className="review-long-line">
        <span className="review-long-tag" aria-hidden="true">{t('review.diff.nowTag')}</span>
        {rightKind === 'value'
          ? <span className={`review-long-text${clamp}`} data-side="after"><span className="sr-only">{t('review.diff.srAfter')}</span>{parts.prefix}<mark>{parts.now}</mark>{parts.suffix}</span>
          : <Value field={field} side="after" text="" reference={false} />}
      </div>
      {toggle}
    </div>
  );
}

function FieldRow({ field, op, entities }: { field: AppReviewField; op: DiffOp; entities: AppReviewEntity[] }) {
  const { t } = useTranslation('chat');
  const text = useValueText(entities);
  const reference = field.key === 'parentId' || field.key === 'topicId' || field.key === 'folderId';
  const before = text(field, 'before');
  const after = text(field, 'after');
  const mode = op === 'create' ? 'after' : op === 'delete' ? 'before' : 'both';
  let values;
  if (!reference && isLongField(field)) values = <LongValue field={field} mode={mode} before={before} after={after} />;
  else if (mode === 'after') values = <><span className="sr-only">{t('review.diff.srSet')}</span><Value field={field} side="after" text={after} reference={reference} /></>;
  else if (mode === 'before') values = <><span className="sr-only">{t('review.diff.srBefore')}</span><Value field={field} side="before" text={before} reference={reference} /></>;
  else values = <>
    <span className="sr-only">{t('review.diff.srBefore')}</span><Value field={field} side="before" text={before} reference={reference} />
    <span className="review-arrow" aria-hidden="true">→</span>
    <span className="sr-only">{t('review.diff.srAfter')}</span><Value field={field} side="after" text={after} reference={reference} />
  </>;
  return (
    <div className="review-field" data-field={field.key}>
      <span className="review-field-label">{field.label}</span>
      <div className="review-field-values">{values}</div>
    </div>
  );
}

function titleOf(entity: AppReviewEntity, untitled: string) {
  return entity.titleAfter || entity.titleBefore || untitled;
}

// Older approval envelopes only have the serialized evidence field.
function reviewCitations(entity: AppReviewEntity) {
  if (entity.chatEvidence) return entity.chatEvidence;
  if (entity.entityType !== 'memory') return [];
  const stored = entity.fields.find(field => field.key === 'evidence')?.after;
  try { return legacyEvidence(typeof stored === 'string' ? JSON.parse(stored) : stored); }
  catch { return []; }
}

function ChangeNode({ node, tone, entities }: { node: DiffNode; tone: DiffTone; entities: AppReviewEntity[] }) {
  const { t } = useTranslation('chat');
  const { entity, op } = node;
  const childOps = new Set(node.children.map((child) => child.op));
  return (
    <li className="review-change" data-op={op} data-entity-id={entity.entityId} data-entity-type={entity.entityType}>
      <div className="review-change-head"><OpTag op={op} tone={tone} /><span className="review-change-title">{titleOf(entity, t('review.untitled'))}</span></div>
      {node.fields.length > 0 && <div className="review-fields">{node.fields.map((field) => <FieldRow key={field.key} field={field} op={op} entities={entities} />)}</div>}
      {reviewCitations(entity).map(ref => <ChatEvidenceLink key={ref.id} citation={ref} />)}
      {node.children.length > 0 && <>
        <p className="review-change-meta">{childOps.size === 1 && childOps.has('create') ? t(`review.diff.childrenCreated.${tone}`, { count: node.children.length }) : t('review.diff.children', { count: node.children.length })}</p>
        <ul className="review-change-children">{node.children.map((child) => <ChangeNode key={`${child.entity.entityType}:${child.entity.entityId}`} node={child} tone={tone} entities={entities} />)}</ul>
      </>}
    </li>
  );
}

/** Task-organised diff: one row per object, its changed fields right below, new children nested under their real parent. */
export function ReviewDiff({ entities, tone }: { entities: AppReviewEntity[]; tone: DiffTone }) {
  const { t } = useTranslation('chat');
  const [showRest, setShowRest] = useState(false);
  const roots = diffTree(entities);
  if (!roots.length) return null;
  const restLine = (node: DiffNode): string => {
    const verb = t(`review.op.${tone}.${node.op}`);
    const title = titleOf(node.entity, t('review.untitled'));
    const own = node.fields.length && node.op !== 'create' && node.op !== 'delete'
      ? t('review.diff.restFields', { verb, title, fields: node.fields.map((field) => field.label).join(t('review.diff.joiner')) })
      : t('review.diff.restItem', { verb, title });
    return [own, ...node.children.map(restLine)].join(t('review.diff.separator'));
  };
  const shown = showRest ? roots : roots.slice(0, FOLD_LIMIT);
  const rest = roots.slice(FOLD_LIMIT);
  return (
    <div className="review-diff-block" data-tone={tone}>
      <ul className="review-changes" data-testid="review-changes" aria-label={t('review.diff.listLabel')}>
        {shown.map((node) => <ChangeNode key={`${node.entity.entityType}:${node.entity.entityId}`} node={node} tone={tone} entities={entities} />)}
      </ul>
      {rest.length > 0 && <div className="review-more">
        {!showRest && <span className="review-more-hint" data-testid="review-rest-summary">{t('review.diff.restHead', { count: rest.length })}{rest.map(restLine).join(t('review.diff.separator'))}</span>}
        <Button variant="plain" size="bare" type="button" className="review-link" aria-expanded={showRest} onClick={() => setShowRest((value) => !value)}>
          {showRest ? t('review.diff.collapseRest', { count: rest.length }) : t('review.diff.expandRest', { count: rest.length })}
          {showRest ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
        </Button>
      </div>}
    </div>
  );
}
