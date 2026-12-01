import { ChatFigureViewer } from '@/components/chat/ChatFigureViewer.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { Maximize2 } from 'lucide-react';
import { svgImageUrl } from '@/lib/safe-svg.js';
import { renderMermaid } from '@/lib/mermaid-render.js';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useTheme } from 'next-themes';
import '@/i18n/index.js';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';

export function MermaidBlock({ source, chat }: { source: string; chat?: boolean }) {
  const { t } = useTranslation('chat');
  const { resolvedTheme } = useTheme();
  const reactId = useId().replace(/:/g, '');
  const attempt = useRef(0);
  const [svg, setSvg] = useState('');
  const [failed, setFailed] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [open, setOpen] = useState(false);

  const opener = useRef<HTMLButtonElement>(null);
  const url = useMemo(() => chat && svg ? svgImageUrl(svg) : '', [chat, svg]);

  useEffect(() => {
    let cancelled = false;
    const id = `mmd${reactId}${attempt.current++}`;
    setFailed(false);
    (async () => {
      const svg = await renderMermaid(source, resolvedTheme === 'dark', false, id);
      if (cancelled) return;
      setSvg(svg);
    })().catch(() => {
      if (!cancelled) {
        setSvg('');
        setFailed(true);
      }
    });
    return () => { cancelled = true; };
  }, [source, resolvedTheme, reactId]);

  const markdownSvg = (markup: string, zoom: boolean) => (
    <div
      className={zoom ? 'overflow-auto [&_svg]:h-auto [&_svg]:!max-w-none' : 'overflow-x-auto [&_svg]:h-auto [&_svg]:!max-w-full'}
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );

  const sourceVisible = failed || showSource;
  return (
    <div data-mermaid-block className="my-2 rounded-lg border border-border bg-muted/30 p-2">
      <div className="mb-2 flex gap-2">
        {chat && <NavIconButton ref={opener} label={t('mermaidBlock.enlarge')} icon={<Maximize2 />} size="icon-xs"
          className="pointer-coarse:size-11" disabled={!svg || failed} onClick={() => setOpen(true)} />}
        {!failed && <Button type="button" variant="outline" size="xs" className={chat ? 'pointer-coarse:min-h-11' : undefined}
          aria-pressed={showSource} onClick={() => setShowSource(value => !value)}>{showSource ? t('mermaidBlock.showDiagram') : t('mermaidBlock.showSource')}</Button>}
        {!chat && <Button type="button" variant="outline" size="xs" disabled={!svg || failed} onClick={() => setOpen(true)}>{t('mermaidBlock.enlarge')}</Button>}
      </div>
      {failed && <p role="status" className="mb-2 text-xs text-destructive">{t('mermaidBlock.failed')}</p>}
      {sourceVisible && <pre className="overflow-x-auto rounded-lg bg-[#0d1117] p-3 text-xs leading-relaxed text-zinc-100">{source}</pre>}
      {!sourceVisible && (!svg || (!chat && open)) && <p className="text-xs text-muted-foreground">{t('mermaidBlock.drawing')}</p>}
      {chat ? <div hidden={sourceVisible}>
        <ChatFigureViewer svg={svg} url={url} title={t('mermaidBlock.title')} alt={t('mermaidBlock.title')}
          open={open} onOpenChange={setOpen} opener={opener} />
      </div> : <>
        {!sourceVisible && !open && svg && markdownSvg(svg, false)}
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent className="max-h-[min(85dvh,calc(100%-3rem))] max-w-[min(56rem,calc(100%-3rem))] overflow-auto">
            <DialogHeader>
              <DialogTitle>{t('mermaidBlock.title')}</DialogTitle>
              <DialogDescription className="sr-only">{t('mermaidBlock.enlarged')}</DialogDescription>
            </DialogHeader>
            {svg && markdownSvg(svg, true)}
          </DialogContent>
        </Dialog>
      </>}
    </div>
  );
}
