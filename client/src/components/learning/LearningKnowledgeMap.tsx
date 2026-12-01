import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { List, MessageSquarePlus, X } from 'lucide-react';
import { askAssistant, contextLabel } from '@/lib/assistant-context.js';
import { learningNodePath } from '@/lib/learning-navigation.js';
import { readLearningPreference, writeLearningPreference } from '@/lib/learning-storage.js';
import { safeSvg } from '@/lib/safe-svg.js';
import { cn } from '@/lib/utils.js';
import { Button } from '@/components/ui/button.js';
import { Modal } from '@/components/ui/modal.js';
import { LearningFigureViewer } from './LearningFigureViewer.js';
import { MasteryBadge } from './MasteryDisplay.js';
import { figureDirectory, figureEmphasis, figureRelationRows, readFigureRelations, type FigureEdgeKind, type FigureElement, type FigureRelations, type LearningFigureView } from './learning-figure.js';
import type { LearningMap, LearningNode } from './learning-model.js';

const EMPTY: FigureRelations = { order: [], edges: [], legend: {}, ignored: 0 };

function parseRelations(svg: string, nodes: LearningNode[]): FigureRelations {
  if (typeof DOMParser === 'undefined') return EMPTY;
  try {
    const document = new DOMParser().parseFromString(safeSvg(svg), 'image/svg+xml');
    return readFigureRelations(document.documentElement as unknown as FigureElement, nodes);
  } catch { return EMPTY; }
}

/**
 * 学习地图主区: the topic's saved 学习主图 with a same-data directory and a detail panel.
 * Relationships come only from what the figure declares; everything else is shown as authored.
 */
export function LearningKnowledgeMap({ scope, map, figure, nodes, mobile, onOpenNode, onAskAssistant, onUpdateFigure }: {
  scope: string; map: LearningMap; figure: LearningFigureView; nodes: LearningNode[]; mobile: boolean;
  onOpenNode: (id: string) => void; onAskAssistant?: () => boolean | void; onUpdateFigure: () => void;
}) {
  const { t } = useTranslation('learning');
  const relations = useMemo(() => parseRelations(figure.svg, nodes), [figure.svg, nodes]);
  const byId = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes]);
  const directory = useMemo(() => figureDirectory(relations.order, nodes), [relations.order, nodes]);
  const pickKey = `figure-pick:${map.id}`;
  const [picked, setPickedState] = useState(() => readLearningPreference(scope, pickKey, ''));
  const [kind, setKind] = useState<'all' | FigureEdgeKind>('all');
  const [mastery, setMastery] = useState(false);
  const [directoryOpen, setDirectoryOpen] = useState(false);
  useEffect(() => { setPickedState(readLearningPreference(scope, pickKey, '')); setKind('all'); }, [scope, pickKey]);
  const setPicked = (id: string) => { setPickedState(id); writeLearningPreference(scope, pickKey, id); if (id) setKind('all'); };
  // A remembered or linked point that is no longer drawn here is not shown as selected.
  const selected = relations.order.includes(picked) ? byId.get(picked) : undefined;
  const emphasis = useMemo(() => figureEmphasis(relations, selected?.id, kind), [relations, selected?.id, kind]);
  const kinds = [...new Set(relations.edges.map(edge => edge.kind))];
  const kindName = (value: FigureEdgeKind) => relations.legend[value] ?? t(`figure.map.kinds.${value}`);
  const missing = figure.missingNodeIds.length + figure.removedNodeIds.length;
  const label = `${map.title} · ${t('figure.title')}`;

  function ask(node: LearningNode) {
    if (onAskAssistant?.() === false) return;
    askAssistant({ kind: 'draft', title: contextLabel(node.title), text: node.detail.slice(0, 20000), learningMapId: map.id, learningNodeId: node.id, learningRevision: node.revision, unsaved: false });
  }

  const directoryList = <nav aria-label={t('figure.map.directory')} data-testid="learning-map-directory" className="space-y-3">
    <p className="text-xs text-muted-foreground">{t('figure.map.directoryHint')}</p>
    {directory.map(group => <div key={group.id || 'root'} className="space-y-0.5">
      {group.title && <p className="px-2 pt-1 text-xs font-semibold text-muted-foreground">{group.title}</p>}
      <ul className="space-y-0.5">{group.items.map(node => <li key={node.id}>
        <Button variant="ghost" aria-current={node.id === selected?.id ? 'true' : undefined}
          className={cn('h-auto min-h-9 w-full justify-start whitespace-normal px-2 py-1.5 text-left text-sm font-normal pointer-coarse:min-h-11', node.id === selected?.id && 'bg-accent font-medium text-accent-foreground')}
          onClick={() => { setPicked(node.id); setDirectoryOpen(false); }}>
          <span className="min-w-0 flex-1">{node.title}</span>{mastery && <MasteryBadge status={node.status} />}
        </Button>
      </li>)}</ul>
    </div>)}
    {missing > 0 && <p className="px-2 text-xs text-muted-foreground" data-testid="learning-map-undrawn">{t('figure.map.undrawn', { count: figure.missingNodeIds.length })}</p>}
  </nav>;

  const relationList = (node: LearningNode) => {
    if (!relations.edges.length) return <p className="text-xs text-muted-foreground" data-testid="learning-map-no-relations">{t('figure.map.noDeclared')}</p>;
    const rows = figureRelationRows(relations, node.id);
    if (!rows.length) return <p className="text-xs text-muted-foreground">{t('figure.map.noneForNode')}</p>;
    return <ul className="space-y-1" data-testid="learning-map-relations">{rows.map(({ edge, otherId, outgoing }) => {
      const other = byId.get(otherId)?.title ?? otherId;
      const meaning = edge.label || kindName(edge.kind);
      return <li key={edge.key}><Button variant="outline" className="h-auto min-h-11 w-full justify-start gap-2 whitespace-normal px-3 py-2 text-left text-sm font-normal" onClick={() => setPicked(otherId)}>
        <span className="learning-map-kind shrink-0" data-kind={edge.kind}>{kindName(edge.kind)}</span>
        <span className="min-w-0 flex-1">{edge.kind === 'contain'
          ? t(outgoing ? 'figure.map.contains' : 'figure.map.containedBy', { title: other })
          : t(outgoing ? 'figure.map.outgoing' : 'figure.map.incoming', { title: other, relation: meaning })}</span>
      </Button></li>;
    })}</ul>;
  };

  const detail = (compact: boolean): ReactNode => {
    if (!selected) return compact ? null : <div className="space-y-3 text-sm" data-testid="learning-map-detail">
      <h2 className="text-xs font-semibold text-muted-foreground">{t('figure.map.howToRead')}</h2>
      <p className="text-muted-foreground">{t('figure.map.readHint')}</p>
      <p className="text-muted-foreground">{relations.edges.length ? t('figure.map.declaredHint', { kinds: kinds.map(kindName).join(t('figure.map.separator')) }) : t('figure.map.noDeclared')}</p>
    </div>;
    const path = learningNodePath(nodes, selected.id).map(node => node.title);
    const excerpt = selected.detail.replace(/[#*`>_]/g, '').replace(/\s+/g, ' ').trim();
    return <div className={cn('space-y-3 text-sm', compact && 'rounded-lg p-3')} data-testid={compact ? 'figure-node-detail' : 'learning-map-detail'}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {path.length > 1 && <p className="truncate text-xs text-muted-foreground">{path.slice(0, -1).join(' / ')}</p>}
          <h2 className="text-base font-semibold">{selected.title}</h2>
        </div>
        {mastery && <MasteryBadge status={selected.status} />}
        <Button variant="ghost" size="icon-sm" className="pointer-coarse:size-11" aria-label={t('figure.map.clear')} title={t('figure.map.clear')} onClick={() => setPicked('')}><X /></Button>
      </div>
      <p className={cn('whitespace-pre-wrap break-words text-muted-foreground', compact ? 'line-clamp-2 text-xs' : 'line-clamp-6')}>{excerpt.slice(0, compact ? 160 : 600) || t('figure.map.noNote')}</p>
      {!compact && <section className="space-y-2"><h3 className="text-xs font-semibold text-muted-foreground">{t('figure.map.relations')}</h3>{relationList(selected)}</section>}
      <div className="flex flex-wrap gap-2">
        <Button className="min-h-11" onClick={() => onOpenNode(selected.id)}>{t('figure.map.openEntry')}</Button>
        <Button variant="outline" className="min-h-11" onClick={() => ask(selected)}><MessageSquarePlus />{t('askAssistant')}</Button>
      </div>
    </div>;
  };

  const toolbar = <div className="flex flex-wrap items-center gap-2">
    {mobile && <Button variant="outline" className="min-h-11" aria-haspopup="dialog" onClick={() => setDirectoryOpen(true)}><List />{t('figure.map.directory')}</Button>}
    {kinds.length > 0 && <div className="flex min-w-0 flex-1 gap-1.5 overflow-x-auto max-sm:flex-nowrap sm:flex-wrap" role="group" aria-label={t('figure.map.kindFilter')} data-testid="learning-map-kinds">
      {(['all', ...kinds] as const).map(value => <Button key={value} variant={kind === value ? 'secondary' : 'ghost'} size="sm" className="min-h-9 shrink-0 rounded-full pointer-coarse:min-h-11" aria-pressed={kind === value}
        onClick={() => { setKind(value); if (value !== 'all') setPicked(''); }}>
        {value !== 'all' && <span className="learning-map-swatch" data-kind={value} aria-hidden="true" />}{value === 'all' ? t('figure.map.allKinds') : kindName(value)}
      </Button>)}
    </div>}
    <Button variant={mastery ? 'secondary' : 'ghost'} className="min-h-11 ml-auto" aria-pressed={mastery} title={t('figure.map.masteryHint')} onClick={() => setMastery(value => !value)}>{t('figure.map.mastery')}</Button>
  </div>;

  const viewer = <LearningFigureViewer scope={scope} mapId={map.id} revision={figure.revision}
    svg={figure.svg} nodes={nodes} selectedId={selected?.id} onPick={setPicked} label={label}
    mastery={mastery} emphasis={emphasis} inlineMaxHeight={mobile ? 420 : 640} revealSelection fullscreenDetail={selected && detail(true)} />;

  return <section className="learning-knowledge-map space-y-3" data-testid="learning-knowledge-map" aria-label={label}
    // Portalled dialogs (full view, directory) bubble through React; only keys pressed inside this section clear the selection.
    onKeyDown={event => { if (event.key === 'Escape' && selected && !event.defaultPrevented && event.currentTarget.contains(event.target as Node)) { event.preventDefault(); setPicked(''); } }}>
    {figure.stale && <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg bg-warning-bg/70 px-3 py-2 text-xs"><span className="flex-1">{t('figure.stale')}</span><Button size="xs" variant="outline" onClick={onUpdateFigure}>{t('figure.update')}</Button></div>}
    {relations.ignored > 0 && <p role="status" className="text-xs text-muted-foreground">{t('figure.map.ignored', { count: relations.ignored })}</p>}
    {mobile ? <>
      {toolbar}
      {viewer}
      {selected && <div className="workspace-sheet p-3">{detail(false)}</div>}
      {directoryOpen && <Modal title={t('figure.map.directory')} onClose={() => setDirectoryOpen(false)} className="max-h-[min(70dvh,560px)]">
        <div className="mb-2 flex items-center justify-between"><strong className="text-sm">{t('figure.map.directory')}</strong><Button variant="ghost" size="icon-sm" className="size-11" aria-label={t('figure.map.closeDirectory')} onClick={() => setDirectoryOpen(false)}><X /></Button></div>
        {directoryList}
      </Modal>}
    </> : <div className="learning-knowledge-map-grid">
      <div className="workspace-sheet min-h-0 overflow-y-auto p-3">{directoryList}</div>
      <div className="min-w-0 space-y-2">{toolbar}{viewer}</div>
      <aside className="workspace-sheet min-h-0 overflow-y-auto p-4" aria-live="polite" aria-label={t('figure.map.detail')}>{detail(false)}</aside>
    </div>}
  </section>;
}
