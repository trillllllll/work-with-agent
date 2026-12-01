import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { Check, ChevronDown, Ellipsis, Map as MapIcon, Plus, X } from 'lucide-react';
import { api } from '@/lib/api.js';
import { askAssistant, contextLabel } from '@/lib/assistant-context.js';
import { learningHash } from '@/lib/learning-navigation.js';
import { useEditorRuntime } from '@/lib/task-editor-runtime.js';
import { Button } from '@/components/ui/button.js';
import { ActionMenu, ActionMenuItem } from '@/components/ui/action-menu.js';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.js';
import { GuidedReference } from '@/components/learning/GuidedReference.js';
import { LearningFigureViewer } from '@/components/learning/LearningFigureViewer.js';
import { MasteryBadge } from '@/components/learning/MasteryDisplay.js';
import { flattenTree, type LearningMapAggregate, type LearningMapSummary, type LearningNode } from '@/components/learning/learning-model.js';
import { isFigureShortcut } from './study-shortcuts.js';
import { LEARNING_FIGURE_EVENT, navigateLearning } from './learning-events.js';
import { PanelHeader } from '@/components/ui/panel-header.js';

/** Topic switcher and the 学习主图 sheet for the study assistant. The figure is one keystroke (M) away while learning. */
export function StudyTopicBar({ topicId, focusNodeId, disabled, onSelectTopic, onNewTopic, onBriefing, onGuided, moreTrigger, onOpenNode, onAsk }: {
  topicId: string; focusNodeId?: string; disabled?: boolean;
  moreTrigger?: Ref<HTMLButtonElement>;
  onSelectTopic: (mapId: string) => void; onNewTopic: () => void; onBriefing: () => void; onGuided: () => void; onOpenNode: (hash: string) => void; onAsk: (prompt: string) => void;
}) {
  const { t } = useTranslation('chat');
  const scope = useEditorRuntime()?.scopeKey;
  const [menu, setMenu] = useState(false);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState('');
  const [fullscreen, setFullscreen] = useState(false);
  const figureButton = useRef<HTMLButtonElement>(null);
  const maps = useQuery({ queryKey: ['learning-maps', scope], queryFn: () => api<{ maps: LearningMapSummary[] }>('/api/v1/learning/maps') });
  const current = maps.data?.maps.find(map => map.id === topicId);
  const aggregate = useQuery({ queryKey: ['learning-map', topicId, scope], enabled: Boolean(current) && open, queryFn: () => api<LearningMapAggregate>(`/api/v1/learning/maps/${encodeURIComponent(topicId)}`) });
  const nodes = useMemo(() => flattenTree(aggregate.data?.tree ?? []), [aggregate.data]);
  const figure = aggregate.data?.figure;
  const node = nodes.find(item => item.id === picked && item.kind === 'item');
  useEffect(() => {
    // M is ignored while the full view is open so it cannot close the sheet underneath.
    const key = (event: KeyboardEvent) => { if (!current || fullscreen || !isFigureShortcut(event)) return; event.preventDefault(); setPicked(''); setOpen(value => !value); };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [current, fullscreen]);
  useEffect(() => { if (!open) setFullscreen(false); }, [open]);
  useEffect(() => { setOpen(false); setPicked(''); }, [topicId]);
  useEffect(() => {
    const show = (event: Event) => {
      const detail = (event as CustomEvent<{ mapId?: string; nodeId?: string }>).detail;
      if (!detail?.mapId) return;
      if (detail.mapId !== topicId) { navigateLearning(learningHash({ mapId: detail.mapId, nodeId: detail.nodeId, tab: 'figure' })); return; }
      setPicked(detail.nodeId ?? ''); setOpen(true);
    };
    window.addEventListener(LEARNING_FIGURE_EVENT, show);
    return () => window.removeEventListener(LEARNING_FIGURE_EVENT, show);
  }, [topicId]);
  const askFigure = (key: 'figure.askDraw' | 'figure.askUpdate') => {
    if (!current) return;
    setOpen(false);
    askAssistant({ kind: 'draft', title: contextLabel(current.title), text: `${current.title}\n${current.goal}`, learningMapId: current.id, learningRevision: current.revision, unsaved: false }, { prompt: t(key) });
  };
  const missing = (figure?.missingNodeIds.length ?? 0) + (figure?.removedNodeIds.length ?? 0);
  // Same card inline and docked in the full view; both actions leave the figure as before.
  const detail = (item: LearningNode, inFullscreen: boolean) => <div className={inFullscreen ? 'space-y-2 rounded-lg p-3 text-sm' : 'mt-2 space-y-2 rounded-lg bg-muted/60 p-3 text-sm'} data-testid="figure-node-detail">
    <div className="flex items-center gap-2"><strong className="min-w-0 flex-1 truncate">{item.title}</strong><MasteryBadge status={item.status} />
      {inFullscreen && <Button variant="ghost" size="icon-sm" className="-my-1 pointer-coarse:size-11" aria-label={t('studyTopic.clearSelection')} title={t('studyTopic.clearSelection')} onClick={() => setPicked('')}><X /></Button>}</div>
    <p className="line-clamp-2 text-xs text-muted-foreground">{item.detail.replace(/[#*`>_-]/g, '').trim().slice(0, 160) || t('studyTopic.noNote')}</p>
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" onClick={() => { setOpen(false); onOpenNode(learningHash({ mapId: topicId, nodeId: item.id })); }}>{t('studyTopic.openNote')}</Button>
      <Button size="sm" variant="outline" onClick={() => { setOpen(false); onAsk(t('studyTopic.askNode', { title: item.title })); }}>{t('studyTopic.askAssistant')}</Button>
    </div>
  </div>;
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverAnchor asChild><div className="assistant-study-tools" role="group" aria-label={t('studyTopic.tools')} data-testid="study-topic-bar" data-chat-tools-region="study">
      <ActionMenu open={menu} onOpenChange={setMenu} trigger={<Button variant="ghost" size="sm" className="min-h-11 min-w-0 gap-1 px-2 font-medium" disabled={disabled} aria-label={t('studyTopic.switch')} title={t('studyTopic.switch')}>
        <span className="truncate">{current?.title ?? t('studyTopic.none')}</span><ChevronDown className="size-3.5 shrink-0" />
      </Button>}>
        {maps.data?.maps.map(map => <ActionMenuItem key={map.id} onSelect={() => onSelectTopic(map.id)}>
          <span className="min-w-0 flex-1 truncate">{map.title}</span><span className="text-xs text-muted-foreground">{map.stats.itemsDone}/{map.stats.items}</span>{map.id === topicId && <Check />}
        </ActionMenuItem>)}
      </ActionMenu>
      <Button ref={figureButton} variant="ghost" size="sm" className="min-h-11 gap-1 px-2" disabled={!current} aria-expanded={open} aria-haspopup="dialog" aria-keyshortcuts="M" title={t('studyTopic.figureShortcut')} onClick={() => { setPicked(''); setOpen(value => !value); }}>
        <MapIcon />{t('studyTopic.figure')}<kbd className="study-topic-kbd">M</kbd>
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild><Button ref={moreTrigger} variant="ghost" size="icon-sm" className="size-11 shrink-0" data-testid="study-more-actions" aria-label={t('studyTopic.moreTools')}><Ellipsis /></Button></DropdownMenuTrigger>
        <DropdownMenuContent data-assistant-floating side="top" align="end">
          <DropdownMenuGroup><DropdownMenuLabel>{t('studyTopic.reviewGroup')}</DropdownMenuLabel>
            <DropdownMenuItem disabled={!current} onSelect={onGuided}>{t('guided:title')}</DropdownMenuItem>
            <DropdownMenuItem disabled={!current} onSelect={onBriefing}>{t('briefing.title')}</DropdownMenuItem>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup><DropdownMenuLabel>{t('studyTopic.topicGroup')}</DropdownMenuLabel>
            <DropdownMenuItem disabled={disabled} onSelect={onNewTopic}><Plus />{t('studyTopic.new')}</DropdownMenuItem>
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div></PopoverAnchor>
    <PopoverContent data-assistant-floating side="top" align="start" onCloseAutoFocus={event => { event.preventDefault(); if (document.activeElement === document.body || !document.activeElement?.isConnected) figureButton.current?.focus(); }} className="w-[min(640px,calc(100vw-1.5rem))] max-h-[min(70dvh,560px)] overflow-y-auto p-3" aria-label={t('studyTopic.figureOf', { title: current?.title ?? '' })} data-testid="study-figure-sheet">
      <PanelHeader as="div" className="mb-2 gap-2" nav={{ close: { onClick: () => setOpen(false), label: t('learningCard.collapse') } }}><h3 className="truncate text-sm font-semibold">{t('studyTopic.figureOf', { title: current?.title ?? '' })}</h3></PanelHeader>
      {aggregate.isLoading ? <p role="status" className="py-6 text-center text-xs text-muted-foreground">{t('studyTopic.loading')}</p>
        : aggregate.isError ? <div role="alert"><p className="text-xs">{aggregate.error.message}</p><Button variant="outline" onClick={() => void aggregate.refetch()}>{t('retry')}</Button></div>
        : !figure ? <div className="space-y-2 rounded-lg border border-dashed p-4 text-sm text-muted-foreground"><p>{t('studyTopic.noFigure')}</p><Button size="sm" variant="outline" onClick={() => askFigure('figure.askDraw')}>{t('studyTopic.drawFigure')}</Button></div>
          : <>
            {figure.stale && <div className="mb-2 flex flex-wrap items-center gap-2 rounded-lg bg-warning-bg/70 px-3 py-2 text-xs" role="status" data-testid="figure-stale"><span className="flex-1">{t('studyTopic.stale', { count: missing })}</span><Button size="xs" variant="outline" onClick={() => askFigure('figure.askUpdate')}>{t('studyTopic.updateFigure')}</Button></div>}
            <GuidedReference scope={scope ?? ''} mapId={topicId} reference={{ kind: 'figure', nodeIds: figure.nodeIds, figureRevision: figure.revision }}>
              <LearningFigureViewer scope={scope} mapId={topicId} revision={figure.revision}
                svg={figure.svg} nodes={nodes} currentId={focusNodeId} selectedId={picked} onPick={setPicked} label={t('studyTopic.figureOf', { title: current?.title ?? '' })}
                onFullscreenChange={setFullscreen} fullscreenDetail={node && detail(node, true)} />
              {node ? detail(node, false) : <p className="mt-2 text-[11px] text-muted-foreground">{t('studyTopic.shortcutHint')}</p>}
            </GuidedReference>
          </>}
    </PopoverContent>
  </Popover>;
}
