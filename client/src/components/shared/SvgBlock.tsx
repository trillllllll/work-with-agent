import { lazy, Suspense, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Minus, Plus } from 'lucide-react';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import type { ChatFigureViewerProps } from '@/components/chat/ChatFigureViewer.js';

const VisualizationBlock = lazy(() => import('@/components/chat/VisualizationBlock.js'));

export function SvgBlock({ source, chat }: { source: string; chat?: boolean }) {
  const id = useId();
  const { t } = useTranslation('chat');
  return <div data-svg-block className="my-2 min-w-0">
    <Suspense fallback={<p role="status" className="p-4 text-xs text-muted-foreground">{t('visualization.rendering')}</p>}>
      <VisualizationBlock markdownViewer={chat ? undefined : MarkdownSvgViewer} block={{ id, index: 0, type: 'svg', status: 'ready', source }} />
    </Suspense>
  </div>;
}

// Keep the existing document, learning-note and Harness Markdown reading surface.
function MarkdownSvgViewer({ title, alt, url, status, open, onOpenChange, actions }: ChatFigureViewerProps) {
  const { t } = useTranslation('chat');
  const [zoom, setZoom] = useState(1);
  const preview = (expanded: boolean) => <>{status}{url && <div className="overflow-auto p-4"><img src={url} alt={alt}
    className="mx-auto h-auto max-h-[50dvh] w-full" style={expanded ? { minWidth: `${zoom * 100}%`, maxHeight: 'none' } : undefined} /></div>}</>;
  return <>
    {preview(false)}
    <Dialog open={open} onOpenChange={value => { setZoom(1); onOpenChange(value); }}>
      <DialogContent data-assistant-floating className="max-w-[min(1000px,calc(100vw-2rem))]">
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon-sm" aria-label={t('visualization.zoomOut')} disabled={zoom <= 0.5} onClick={() => setZoom(value => value - .25)}><Minus /></Button>
          <span className="text-xs">{Math.round(zoom * 100)}%</span>
          <Button variant="ghost" size="icon-sm" aria-label={t('visualization.zoomIn')} disabled={zoom >= 3} onClick={() => setZoom(value => value + .25)}><Plus /></Button>
        </div>
        <div className="max-h-[65dvh] overflow-auto">{preview(true)}</div>{actions}
      </DialogContent>
    </Dialog>
  </>;
}
