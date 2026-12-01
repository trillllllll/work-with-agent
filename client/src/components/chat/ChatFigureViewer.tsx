import { useCallback, useMemo, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { FigureDialog, FigureViewport } from '@/components/ui/figure-viewport.js';
import { svgContentSize } from '@/components/ui/figure-view.js';

export type ChatFigureViewerProps = {
  svg: string; url: string; title: string; alt: string; open: boolean; onOpenChange: (value: boolean) => void;
  opener: RefObject<HTMLButtonElement | null>; actions?: ReactNode; status?: ReactNode;
};

export function ChatFigureViewer({ svg, url, title, alt, open, onOpenChange, opener, actions, status }: ChatFigureViewerProps) {
  const { t } = useTranslation('chat');
  // Mermaid often supplies a percentage width. Read the sanitized document's viewBox in
  // isolation, so 100% can represent the drawing units on both a phone and a desktop.
  const intrinsic = useMemo(() => svg ? svgContentSize(new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement) : null, [svg]);
  const measure = useCallback((layer: HTMLElement) => {
    if (intrinsic) return intrinsic;
    const image = layer.querySelector('img');
    return image?.naturalWidth ? { width: image.naturalWidth, height: image.naturalHeight } : null;
  }, [intrinsic]);
  const labels = { controls: t('common:figure.controls'), zoomIn: t('visualization.zoomIn'), zoomOut: t('visualization.zoomOut') };
  const canvas = (mode: 'inline' | 'fullscreen') => url && <FigureViewport mode={mode} label={title} labels={labels}
    measureContent={measure} minimumFitRatio={0.5} className={mode === 'inline' ? 'figure-image-inline' : undefined}>
    <img src={url} alt={alt} draggable={false} />
  </FigureViewport>;
  return <>
    {status}{canvas('inline')}
    <FigureDialog open={open} onOpenChange={onOpenChange} returnFocus={opener} label={title} actions={actions}>
      {status}{canvas('fullscreen')}
    </FigureDialog>
  </>;
}
