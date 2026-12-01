import { useCallback, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { FigureDialog, FigureViewport } from '@/components/ui/figure-viewport.js';
import { svgContentSize } from '@/components/ui/figure-view.js';
import { LearningFigure } from './LearningFigure.js';
import { learningFigureMemory } from './learning-figure-memory.js';

function measureDrawing(layer: HTMLElement) {
  const svg = layer.querySelector('svg');
  if (!svg) return null;
  const size = svgContentSize(svg);
  if (size) return size;
  try { return svg.getBBox(); } catch { return null; }
}

function findNode(layer: HTMLElement, id?: string) {
  return id ? layer.querySelector(`[data-node-id="${CSS.escape(id)}"]`) : null;
}

export function LearningFigureViewer({ scope, mapId, revision, fullscreenDetail, onFullscreenChange, inlineMaxHeight, revealSelection, ...figure }:
  ComponentProps<typeof LearningFigure> & {
    scope: string | undefined; mapId: string; revision: number;
    fullscreenDetail?: ReactNode; onFullscreenChange?: (open: boolean) => void;
    inlineMaxHeight?: number; revealSelection?: boolean;
  }) {
  const { t } = useTranslation('learning');
  const [fullscreen, setFullscreen] = useState(false);
  const more = useRef<HTMLButtonElement>(null);
  const change = (open: boolean) => { setFullscreen(open); onFullscreenChange?.(open); };
  const selected = useCallback((layer: HTMLElement) => findNode(layer, figure.selectedId), [figure.selectedId]);
  const memories = useMemo(() => ({
    inline: learningFigureMemory(scope, mapId, revision, 'inline'),
    fullscreen: learningFigureMemory(scope, mapId, revision, 'fullscreen'),
  }), [scope, mapId, revision]);
  const canvas = (mode: 'inline' | 'fullscreen') => <FigureViewport key={memories[mode] ? JSON.stringify([scope, mapId, revision, mode]) : figure.svg} mode={mode}
    memory={memories[mode]} testId="learning-figure"
    label={figure.label} labels={{ controls: t('figure.viewControls'), zoomIn: t('figure.zoomIn'), zoomOut: t('figure.zoomOut') }}
    measureContent={measureDrawing} inlineMaxHeight={inlineMaxHeight}
    openingTarget={layer => selected(layer) ?? findNode(layer, figure.currentId)}
    revealTarget={mode === 'fullscreen' || revealSelection ? selected : undefined}
    dock={mode === 'fullscreen' ? fullscreenDetail : undefined} moreRef={mode === 'inline' ? more : undefined}
    onToggleFullscreen={() => change(mode === 'inline')}>
    <LearningFigure {...figure} className="learning-figure-zoomable" />
  </FigureViewport>;

  return <>
    {canvas('inline')}
    <FigureDialog open={fullscreen} onOpenChange={change} returnFocus={more} label={figure.label} testId="learning-figure-fullscreen"
      actions={<span className="shrink-0 text-xs text-muted-foreground">{t('common:figure.fullscreen')}</span>}>
      {canvas('fullscreen')}
    </FigureDialog>
  </>;
}
