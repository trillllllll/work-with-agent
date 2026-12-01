import { PreviewAcknowledgement } from '@/lib/preview-acknowledgement.js';
import { api } from '@/lib/api.js';
import { memo, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useTheme } from 'next-themes';
import { useProgressiveSvg } from '@/lib/use-progressive-svg.js';
import { svgImageUrl } from '@/lib/safe-svg.js';
import { Code, Copy, Download, Maximize2 } from 'lucide-react';
import { toast } from 'sonner';
import { ChatFigureViewer, type ChatFigureViewerProps } from './ChatFigureViewer.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { Button } from '@/components/ui/button.js';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import type { ContentBlock } from '@/lib/message-blocks.js';
import type { ChartSpec, ImageResult } from '../../../../server/src/agent/content-blocks.js';
import type { EChartsCoreOption, EChartsType } from 'echarts/core';
import { t } from '../../i18n/index.js';

export function save(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob); const link = document.createElement('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
async function savePng(svg: string, name: string) {
  const img = new Image(); img.src = svgImageUrl(svg); await img.decode();
  const canvas = document.createElement('canvas');
  const scale = Math.min(2, 4096 / Math.max(img.naturalWidth || 800, img.naturalHeight || 500));
  canvas.width = Math.ceil((img.naturalWidth || 800) * scale); canvas.height = Math.ceil((img.naturalHeight || 500) * scale);
  const ctx = canvas.getContext('2d'); if (!ctx) throw new Error(t('chat:visualization.canvasFailed'));
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error(t('chat:visualization.exportFailed'))), 'image/png'));
  save(blob, name);
}
function chartOption(spec: ChartSpec, dark: boolean): EChartsCoreOption {
  const colors = dark ? ['#a9c3ce', '#d6b98c', '#acc5a6', '#c3add5'] : ['#416e85', '#a77634', '#5a8050', '#805ca1'];
  const common = { color: colors, backgroundColor: 'transparent', textStyle: { color: dark ? '#d4d4d4' : '#343434' }, animation: !matchMedia('(prefers-reduced-motion: reduce)').matches,
    tooltip: { trigger: spec.kind === 'line' || spec.kind === 'bar' ? 'axis' : 'item', renderMode: 'richText' }, legend: { top: 4, textStyle: { color: dark ? '#aaa' : '#666' } } };
  if (spec.kind === 'pie') return { ...common, series: [{ type: 'pie', radius: ['25%', '65%'], center: ['50%', '55%'], data: spec.values }] } as EChartsCoreOption;
  if (spec.kind === 'scatter') return { ...common, xAxis: { type: 'value' }, yAxis: { type: 'value' }, grid: { top: 44, bottom: 35, left: 50, right: 20 }, series: spec.series.map((row) => ({ name: row.name, type: 'scatter', data: row.values })) } as EChartsCoreOption;
  return { ...common, grid: { top: 44, bottom: 45, left: 50, right: 20 }, xAxis: { type: 'category', data: spec.categories, axisLabel: { hideOverlap: true } }, yAxis: { type: 'value', name: spec.unit || '' }, series: spec.series.map((row) => ({ name: row.name, type: spec.kind, data: row.values, connectNulls: false })) } as EChartsCoreOption;
}
export function Chart({ spec, dark, onReady, onPaint, large = false }: { spec: ChartSpec; dark: boolean; onReady?: (chart: EChartsType | null) => void; onPaint?: () => void; large?: boolean }) {
  const { t } = useTranslation('chat');
  const host = useRef<HTMLDivElement>(null); const instance = useRef<EChartsType | null>(null);
  const [ready, setReady] = useState(false); const [error, setError] = useState('');
  const callbacks = useRef({ onReady, onPaint }); callbacks.current = { onReady, onPaint };
  useEffect(() => {
    let disposed = false; let observer: ResizeObserver | undefined;
    void (async () => {
      const [core, charts, components, renderers] = await Promise.all([import('echarts/core'), import('echarts/charts'), import('echarts/components'), import('echarts/renderers')]);
      if (disposed || !host.current) return;
      core.use([charts.LineChart, charts.BarChart, charts.PieChart, charts.ScatterChart, components.GridComponent, components.TooltipComponent, components.LegendComponent, renderers.CanvasRenderer]);
      instance.current = core.init(host.current); callbacks.current.onReady?.(instance.current); setReady(true);
      observer = new ResizeObserver(() => instance.current?.resize()); observer.observe(host.current);
    })().catch((reason) => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; observer?.disconnect(); callbacks.current.onReady?.(null); instance.current?.dispose(); instance.current = null; };
  }, []);
  useEffect(() => {
    if (!ready || !instance.current) return;
    try { instance.current.setOption(chartOption(spec, dark), { notMerge: true }); callbacks.current.onPaint?.(); }
    catch (reason) { setError(String(reason)); }
  }, [spec, dark, ready]);
  return <>{error && <p role="alert">{error}</p>}<div ref={host} role="img" aria-label={t('visualization.chartLabel', { title: spec.title, label: spec.provenance.label })} className={large ? 'h-[min(60dvh,480px)] w-full' : 'h-72 w-full'} /></>;
}
function ImageGallery({ items, layout = 'grid' }: { items: ImageResult[]; layout?: ContentBlock['layout'] }) {
  const { t } = useTranslation('chat');
  const [position, setPosition] = useState(0); const [preview, setPreview] = useState<ImageResult | null>(null); const [failed, setFailed] = useState<Set<string>>(new Set());
  const visible = layout === 'carousel' ? items.slice(position, position + 1) : layout === 'single' ? items.slice(0, 1) : items;
  return <><div className={layout === 'grid' ? 'grid grid-cols-2 gap-3 p-3' : 'p-3'}>{visible.map((item) => <figure key={item.id} className="min-w-0"><Button variant="row" size="bare" type="button" onClick={() => setPreview(item)} className="flex min-h-28 w-full items-center justify-center overflow-hidden rounded-lg" aria-label={t('visualization.viewImage', { title: item.title })}>{failed.has(item.id) ? <span className="p-4 text-xs text-muted-foreground">{t('visualization.imageExpired')}</span> : <img src={item.thumbnail} alt={item.title} loading="lazy" referrerPolicy="no-referrer" className="max-h-64 w-full object-contain" onError={() => setFailed((current) => new Set([...current, item.id]))} />}</Button><figcaption className="mt-1 truncate text-[11px] text-muted-foreground"><a href={item.sourceUrl} target="_blank" rel="noopener noreferrer">{t('visualization.imageSource', { title: item.title })}</a></figcaption></figure>)}</div>{layout === 'carousel' && <div className="flex items-center justify-center gap-3 pb-3"><Button size="sm" variant="ghost" disabled={!position} onClick={() => setPosition((value) => value - 1)}>{t('visualization.previous')}</Button><span className="text-xs">{position + 1} / {items.length}</span><Button size="sm" variant="ghost" disabled={position >= items.length - 1} onClick={() => setPosition((value) => value + 1)}>{t('visualization.next')}</Button></div>}
    <Dialog open={Boolean(preview)} onOpenChange={(open) => { if (!open) setPreview(null); }}><DialogContent data-assistant-floating className="max-w-[min(900px,calc(100vw-2rem))]"><DialogHeader><DialogTitle>{preview?.title}</DialogTitle></DialogHeader>{preview && <><img src={preview.url} alt={preview.title} referrerPolicy="no-referrer" className="max-h-[65dvh] w-full object-contain" onError={() => toast.error(t('visualization.fullImageFailed'))} /><a className="text-sm underline" href={preview.sourceUrl} target="_blank" rel="noopener noreferrer">{t('visualization.viewImageSource')}</a></>}</DialogContent></Dialog>
  </>;
}
export function VisualFrame({ title, children, navigation, actions, source, caption }: { navigation?: ReactNode; title: string; children: ReactNode; actions?: ReactNode; source: string; caption?: string }) {
  const { t } = useTranslation('chat');
  const [showSource, setShowSource] = useState(false);
  return <section data-figure-card={navigation ? '' : undefined} className="overflow-hidden rounded-xl border bg-muted/10"><header className="flex min-w-0 flex-wrap items-center gap-1 border-b px-3 py-2">{navigation}<h3 className="min-w-20 flex-1 text-xs font-medium">{title}</h3><Button size="icon-xs" variant="ghost" title={t('clipboard.viewSource')} aria-label={t('clipboard.viewSource')} aria-pressed={showSource} onClick={() => setShowSource((value) => !value)}><Code /></Button><Button size="icon-xs" variant="ghost" title={t('clipboard.copySource')} aria-label={t('clipboard.copySource')} onClick={() => void navigator.clipboard.writeText(source).then(() => toast.success(t('clipboard.sourceCopied')), () => toast.error(t('clipboard.copyFailed')))}><Copy /></Button>{actions}</header>{showSource && <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words p-4 text-xs">{source}</pre>}<div hidden={showSource}>{children}</div>{caption && <p className="border-t px-3 py-2 text-[10px] text-muted-foreground">{caption}</p>}</section>;
}
export default memo(function VisualizationBlock({ block, markdownViewer }: {
  block: ContentBlock;
  /** Non-chat Markdown supplies its existing reading dialog. Chat uses the interactive viewport. */
  markdownViewer?: ComponentType<ChatFigureViewerProps>;
}) {
  const { t } = useTranslation('chat');
  const { resolvedTheme } = useTheme(); const dark = resolvedTheme === 'dark';
  const graphic = block.type === 'mermaid' || block.type === 'svg';
  // Non-graphic blocks do not import or invoke Mermaid.
  const graphicBlock = graphic ? block : { ...block, source: '', type: 'pending' as const };
  const { svg, url, error, complete, identity } = useProgressiveSvg(graphicBlock, dark);
  const spec = block.status === 'ready' ? block.spec : block.previewSpec;
  const acknowledgement = useRef<PreviewAcknowledgement | null>(null);
  useEffect(() => {
    const current = new PreviewAcknowledgement(source => api(`/api/messages/${encodeURIComponent(block.id.slice(0, block.id.lastIndexOf(':')))}/block-preview`, { method: 'POST', body: JSON.stringify({ blockId: block.id, source }) }));
    acknowledgement.current = current;
    return () => { current.dispose(); };
  }, [block.id]);
  useEffect(() => {
    if (block.type === 'mermaid' && svg && identity && block.status !== 'ready') acknowledgement.current?.update(identity);
  }, [block.id, block.type, block.status, svg, identity]);
  const [large, setLarge] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const chartRef = useRef<EChartsType | null>(null); const largeChartRef = useRef<EChartsType | null>(null);
  const typeKey = block.type === 'mermaid' ? 'mermaid' : block.type === 'svg' ? 'svg' : block.type === 'chart' ? 'chart' : block.type === 'image_search' ? 'imageSearch' : '';
  const title = block.title || spec?.title || (typeKey ? t(`visualization.type.${typeKey}`) : t('visualization.type.fallback'));
  const source = block.source || JSON.stringify(spec || block.items || {}, null, 2);
  const exported = async (png: boolean) => {
    try {
      if (block.type === 'chart') {
        const chart = large ? largeChartRef.current : chartRef.current;
        if (!chart) throw new Error(t('visualization.chartNotReady'));
        const response = await fetch(chart.getDataURL({ type: 'png', pixelRatio: 2, backgroundColor: dark ? '#222222' : '#ffffff' })); save(await response.blob(), 'chart.png');
      } else if (svg) { if (png) await savePng(svg, 'diagram.png'); else save(new Blob([svg], { type: 'image/svg+xml' }), 'diagram.svg'); }
      else throw new Error(t('visualization.graphicNotReady'));
      toast.success(t('visualization.exported'));
    } catch (reason) { toast.error(reason instanceof Error ? reason.message : t('visualization.exportFailed')); }
  };
  const status = <>
    {error && <p role="alert" className="p-4 text-xs text-destructive">{t('visualization.graphicFailed', { error })}</p>}
    {!error && block.status === 'ready' && !complete && <p role="status" className="p-4 text-xs text-muted-foreground">{t('visualization.rendering')}</p>}
  </>;
  // Stable callbacks keep chart instances alive while surrounding text streams.
  const mainReady = useRef((chart: EChartsType | null) => { chartRef.current = chart; }).current;
  const expandedReady = useRef((chart: EChartsType | null) => { largeChartRef.current = chart; }).current;
  const renderChart = (expanded: boolean) => block.type === 'chart' && spec ? <Chart spec={spec} dark={dark} large={expanded} onReady={expanded ? expandedReady : mainReady} /> : null;
  const provenance = spec?.provenance;
  const caption = provenance ? t(provenance.kind === 'simulated' ? 'visualization.captionSimulated' : provenance.kind === 'tool' ? 'visualization.captionVerified' : 'visualization.captionUnverified', { label: provenance.label }) : block.type === 'image_search' ? t('visualization.captionSearch') : block.alt;
  const enlargeLabel = t('visualization.enlarge');
  const pngLabel = t('visualization.exportPng');
  const downloadPng = <Button size="icon-xs" variant="ghost" title={pngLabel} aria-label={pngLabel} onClick={() => void exported(true)}><Download /></Button>;
  const downloadSvg = <Button size="xs" variant="ghost" onClick={() => void exported(false)}>SVG</Button>;
  const pending = block.status === 'pending' && <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t('messageBlocks.generating')}</p>;

  if (graphic) {
    const Viewer = markdownViewer ?? ChatFigureViewer;
    const enlarge = <NavIconButton ref={opener} size="icon-xs" label={enlargeLabel} icon={<Maximize2 />} onClick={() => setLarge(true)} />;
    return <VisualFrame title={title} source={source} caption={caption} navigation={markdownViewer ? undefined : enlarge}
      actions={<>{markdownViewer && <Button size="icon-xs" variant="ghost" title={enlargeLabel} aria-label={enlargeLabel} onClick={() => setLarge(true)}><Maximize2 /></Button>}{downloadPng}{downloadSvg}</>}>
      {pending}
      <Viewer svg={svg} url={url} title={title} alt={block.alt || title} status={status}
        open={large} onOpenChange={setLarge} opener={opener} actions={markdownViewer
          ? <Button variant="outline" size="sm" onClick={() => void exported(true)}>{pngLabel}</Button>
          : <>{downloadPng}{downloadSvg}</>} />
    </VisualFrame>;
  }

  return <VisualFrame title={title} source={source} caption={caption} actions={block.type !== 'image_search' && <>
    <Button size="icon-xs" variant="ghost" title={enlargeLabel} aria-label={enlargeLabel} onClick={() => setLarge(true)}><Maximize2 /></Button>{downloadPng}</>}>
    {pending}
    {block.type === 'image_search' ? <ImageGallery items={block.items ?? []} layout={block.layout} /> : renderChart(false)}
    <Dialog open={large} onOpenChange={setLarge}><DialogContent data-assistant-floating className="max-w-[min(1000px,calc(100vw-2rem))]"><DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader><div className="max-h-[65dvh] overflow-auto">{renderChart(true)}</div><Button variant="outline" size="sm" onClick={() => void exported(true)}>{pngLabel}</Button></DialogContent></Dialog>
  </VisualFrame>;
});
