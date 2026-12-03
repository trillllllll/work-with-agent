import { Input } from '@/components/ui/input.js';
import { Button } from '@/components/ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover.js';
import { api, type ModelCatalog, type ModelCatalogEntry } from '@/lib/api.js';
import { kimiCodeModelsUrl } from '../../../../server/src/domain/kimi-code.js';
import { toast } from 'sonner';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Loader2 } from 'lucide-react';
import { cn } from 'cn';

// Only saved generic profiles share a session cache. Drafts and explicit keys stay component-local.
const catalogCache = new Map<string, ModelCatalogEntry[]>();
const fmtWindow = (value: number) => (value >= 1000 ? `${Math.round(value / 1000)}K` : String(value));
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return url; } };

type ModelPickerProps = {
  /** Saved generic profiles keep the Key server-side; draft queries require an explicit target and Key. */
  baseUrl?: string;
  apiKey?: string;
  profileId?: string;
  value: string;
  /** The second argument is present only when a generic provider declares a context limit. */
  onPick: (modelId: string, contextWindow?: number) => void;
  side?: 'top' | 'bottom';
  profileOptions?: (close: () => void) => ReactNode;
  showCatalog?: boolean;
  /** Public static IDs never use the generic catalog proxy or its cache. */
  staticModelIds?: readonly string[];
  cacheCatalog?: boolean;
  children: ReactElement;
};

/** Searchable model IDs with manual entry; generic catalogs are remote, static catalogs never fetch. */
export function ModelPicker({ baseUrl, apiKey, profileId, value, onPick, side = 'bottom', profileOptions, showCatalog = true, staticModelIds, cacheCatalog = true, children }: ModelPickerProps) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const isStatic = Boolean(staticModelIds);
  const staticEntries = staticModelIds?.map(id => ({ id }));
  const cacheKey = !isStatic && cacheCatalog && profileId ? JSON.stringify([profileId, baseUrl?.trim().replace(/\/+$/, '') ?? '']) : null;
  const scope = isStatic ? 'static' : JSON.stringify([baseUrl ?? '', profileId ?? '', cacheKey]);
  const requestVersion = useRef(0);
  const [entries, setEntries] = useState<ModelCatalogEntry[] | null>(() => staticEntries ?? (cacheKey ? catalogCache.get(cacheKey) ?? null : null));
  const [failure, setFailure] = useState<{ reason: 'unreachable' | 'http_error'; status?: number } | null>(null);
  const fetchModels = useMutation({
    mutationFn: (request: { version: number; cacheKey: string | null; body: string }) => api<ModelCatalog>('/api/settings/models', { method: 'POST', body: request.body }),
    onSuccess: (data, request) => {
      if (request.version !== requestVersion.current) return;
      if ('models' in data) {
        if (request.cacheKey) catalogCache.set(request.cacheKey, data.models);
        setEntries(data.models);
        setFailure(null);
        if (data.models.length) toast.success(t('modelSettings.modelFetched', { count: data.models.length }));
      } else {
        setEntries(null);
        setFailure(data);
        toast.error(data.reason === 'http_error' ? t('modelSettings.modelFetchFailed.http_error', { status: data.status ?? '' }) : t('modelSettings.modelFetchFailed.unreachable'));
      }
    },
    onError: (error: Error, request) => { if (request.version === requestVersion.current) toast.error(error.message); },
  });

  useEffect(() => {
    requestVersion.current += 1;
    fetchModels.reset();
    setEntries(staticEntries ?? (cacheKey ? catalogCache.get(cacheKey) ?? null : null));
    setFailure(null);
    setQuery('');
  }, [scope, apiKey]);

  const load = () => {
    if (isStatic) return;
    const version = ++requestVersion.current;
    const body = JSON.stringify({ ...(baseUrl?.trim() ? { baseUrl: baseUrl.trim() } : {}), ...(apiKey?.trim() ? { apiKey: apiKey.trim() } : {}), ...(profileId ? { profileId } : {}) });
    fetchModels.mutate({ version, cacheKey, body });
  };
  const trimmed = query.trim();
  const lower = trimmed.toLowerCase();
  const exact = entries?.some((entry) => entry.id.toLowerCase() === lower);
  const filtered = entries && trimmed ? entries.filter((entry) => entry.id.toLowerCase().includes(lower)) : entries;
  const pick = (entry: ModelCatalogEntry) => { onPick(entry.id, entry.contextWindow); setOpen(false); setQuery(''); };
  const pickExactOrCustom = () => {
    const match = entries?.find((entry) => entry.id.toLowerCase() === lower);
    pick(match ?? { id: trimmed });
  };
  const rowClass = 'flex w-full min-w-0 items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs hover:bg-[var(--menu-highlight)]';

  return (
    <Popover open={open} onOpenChange={(next) => { setOpen(next); if (!next) setQuery(''); }}>
      <PopoverTrigger asChild>{children}</PopoverTrigger>
      <PopoverContent side={side} align="start" collisionPadding={8} className="w-80 max-w-[calc(100vw-1rem)] p-0">
        {profileOptions?.(() => setOpen(false))}
        {showCatalog && <>
        <div className="border-b border-[var(--glass-divider)] p-2">
          <Input
            variant="inline"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && trimmed) { event.preventDefault(); pickExactOrCustom(); } }}
            placeholder={t('modelSettings.modelSearchPlaceholder')}
            aria-label={t('modelSettings.modelSearchPlaceholder')}
            className="w-full rounded-lg border bg-transparent p-2 text-xs"
          />
        </div>
        <div className="max-h-64 overflow-y-auto p-1" role="listbox" aria-label={t(isStatic ? 'modelSettings.modelChoose' : 'modelSettings.modelFetch')}>
          {failure && !entries && (
            <p className="p-3 text-center text-xs text-destructive">
              {failure.reason === 'http_error' ? t('modelSettings.modelFetchFailed.http_error', { status: failure.status ?? '' }) : t('modelSettings.modelFetchFailed.unreachable')}
              <br />
              <span className="text-muted-foreground">{t('modelSettings.modelManualHint')}</span>
            </p>
          )}
          {!entries && !failure && <p className="p-4 text-center text-xs text-muted-foreground">{t('modelSettings.modelEmpty')}</p>}
          {trimmed && !exact && (
            <Button type="button" variant="plain" size="bare" role="option" aria-selected={trimmed === value} className={cn(rowClass, 'text-primary')} onClick={() => pick({ id: trimmed })}>
              <Check className={cn('size-3.5 shrink-0', trimmed === value ? 'text-primary' : 'invisible')} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate font-mono">{t('modelSettings.customModel', { id: trimmed })}</span>
            </Button>
          )}
          {filtered?.map((entry) => (
            <Button type="button" variant="plain" size="bare" role="option" aria-selected={entry.id === value} key={entry.id} className={rowClass} onClick={() => pick(entry)}>
              <Check className={cn('size-3.5 shrink-0', entry.id === value ? 'text-primary' : 'invisible')} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate font-mono">{entry.id}</span>
              {entry.contextWindow ? <span className="shrink-0 text-[11px] text-muted-foreground">{fmtWindow(entry.contextWindow)}</span> : null}
            </Button>
          ))}
          {entries && !filtered?.length && (exact || !trimmed) && <p className="p-3 text-center text-xs text-muted-foreground">{t('modelSettings.modelNoMatch', { query: trimmed })}</p>}
        </div>
        {isStatic ? <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-[var(--glass-divider)] px-3 py-2 text-[11px] text-muted-foreground">
          <span>{t('modelSettings.publicRecommendation')}</span>
          <a className="ml-auto shrink-0 text-brand-link underline" href={kimiCodeModelsUrl} target="_blank" rel="noreferrer">{t('modelSettings.officialModelCatalog')}</a>
        </div> : <div className="flex items-center gap-2 border-t border-[var(--glass-divider)] px-3 py-2 text-[11px] text-muted-foreground">
          <span className="min-w-0 truncate">{hostOf(baseUrl ?? '')}/models</span>
          <Button type="button" variant="outline" size="sm" className="ml-auto shrink-0" disabled={fetchModels.isPending} onClick={load}>
            {fetchModels.isPending ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" /> : null}
            {entries ? t('modelSettings.modelRefetch') : t('modelSettings.modelFetch')}
          </Button>
        </div>}
        </>}
      </PopoverContent>
    </Popover>
  );
}
