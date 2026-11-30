import { GroupedFilterMenu } from '@/components/ui/filter-menu.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { MemoryExtractionJobs } from './MemoryExtractionJobs.js';
import { usePageContext } from '@/lib/assistant-context.js';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Ellipsis, Search, X } from 'lucide-react';
import { intlLocale } from '../../i18n/index.js';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, type Topic } from '@/lib/api.js';
import { json, parseStored, submitCommands, usePlatformAction, type Command } from '@/lib/platform.js';
import { useMediaQuery } from '@/hooks/useMediaQuery.js';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { Textarea } from '@/components/ui/textarea.js';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.js';
import { BodyText } from '@/components/shared/BodyText.js';
import type { KnowledgeSection } from '@/hooks/useHashRoute.js';
import { ChatEvidenceLink } from './ChatEvidenceLink.js';
import { ContextPicker, type Evidence } from './ContextPicker.js';
import { KnowledgeGraph } from './KnowledgeGraph.js';
import { KnowledgeTree } from './KnowledgeTree.js';
import { MaterialBrowser } from './MaterialBrowser.js';
import { openDocument, openNewDocument } from '@/components/documents/open.js';
import { OrganizationPrompt } from './OrganizationPrompt.js';
import { asLabels, MemorySummary, memoryKindKeys, originKeys, relativeTime, Stars } from './memory-view.js';
import './work-context.css';

type PageResult<T> = { items: T[]; total: number; nextCursor: number | null };
type Resource = { topicId?: string | null; id: string; title: string; kind: string; revision: number; content?: string; uri?: string; health?: string; status?: string; evidence?: Evidence[]; archivedAt?: string | null; versions?: any[]; importance?: number; labels?: string[]; origin?: string; createdAt?: string; updatedAt?: string };
type ResourceEditing = { id: string; resource?: Resource; draft: MemoryEditorDraft };
type BriefDraft = { notes: string; revision: number };
type KnowledgeTab = KnowledgeSection;
type PrimarySection = 'brief' | 'materials' | 'memories';
type MemoryStatus = 'active' | 'history' | 'all';
type AutoJobStatus = 'queued' | 'running' | 'proposed' | 'completed' | 'failed' | 'cancelled';
type AutoMemoryState = {
  scopeKey: string;
  topicId: string | null;
  enabled: boolean;
  revision: number;
  state: 'disabled' | 'unconfigured' | 'archived' | 'queued' | 'running' | 'failed' | 'idle';
  pendingSourceCount: number;
  failedSourceCount: number;
  pendingProposalCount: number;
  dueAt: string | null;
  lastStartedAt: string | null;
  lastCompletedAt: string | null;
  latestJob: null | { id: string; status: AutoJobStatus; errorCode: string | null; errorMessage: string | null };
};
type ProposalItem = { id: string; revision: number; status: string; commands: Command[] | string; preview: unknown; createdAt: string };

const PAGE_SIZE = 40;
const proposalActionKinds = ['memory.create', 'memory.update', 'memory.retire'] as const;
const primarySections: readonly PrimarySection[] = ['brief', 'materials', 'memories'];
const isPrimary = (section: string): section is PrimarySection => (primarySections as readonly string[]).includes(section);
/** Radix menu radio values must be non-empty; the inbox scope is the empty topic id. */
const INBOX_VALUE = 'inbox';

function scopeQuery(topicId: string) {
  return `topicId=${encodeURIComponent(topicId || 'inbox')}`;
}

function nodeText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  if (typeof node === 'object' && 'props' in node) return nodeText((node as { props?: { children?: ReactNode } }).props?.children);
  return '';
}

function useSubmittedQuery(value: string) {
  const [submitted, setSubmitted] = useState('');
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composing) return;
    const handle = window.setTimeout(() => setSubmitted(value.trim()), 200);
    return () => window.clearTimeout(handle);
  }, [value, composing]);
  return {
    submitted,
    onCompositionStart: () => setComposing(true),
    onCompositionEnd: () => setComposing(false),
  };
}

export function KnowledgePage({
  topics,
  archivedTopics = [],
  initialTopicId = '',
  topicId: controlledTopicId,
  topicExplicit = false,
  topicsReady = true,
  section: controlledSection,
  taskId,
  initialTab,
  onLocate,
  onOpenSettings,
}: {
  topics: Topic[];
  archivedTopics?: Topic[];
  initialTopicId?: string;
  topicId?: string;
  topicExplicit?: boolean;
  topicsReady?: boolean;
  section?: KnowledgeTab;
  taskId?: string;
  initialTab?: KnowledgeTab;
  onLocate?: (section: KnowledgeTab, topicId: string) => void;
  onOpenSettings?: () => void;
}) {
  const { t } = useTranslation('knowledge');
  const primaryTabs = [
    ['brief', t('page.tabs.brief')],
    ['materials', t('page.tabs.materials')],
    ['memories', t('page.tabs.memories')],
  ] as const;
  const embedded = Boolean(taskId);
  const narrow = useMediaQuery('(max-width: 479px)');
  const [filterTarget, setFilterTarget] = useState<HTMLDivElement | null>(null);
  const [localTopic, setLocalTopic] = useState(initialTopicId);
  const [localSection, setLocalSection] = useState<KnowledgeTab>(initialTab ?? 'materials');
  const topicId = embedded ? localTopic : (controlledTopicId ?? '');
  const section = embedded ? localSection : (controlledSection ?? 'brief');
  const [cursor, setCursor] = useState(0);
  const [searchInput, setSearchInput] = useState('');
  const [mobileSearch, setMobileSearch] = useState(false);
  const [organizing, setOrganizing] = useState(false);
  const [memoryInput, setMemoryInput] = useState('');
  const [memoryStatus, setMemoryStatus] = useState<MemoryStatus>('active');
  const [searchHistory, setSearchHistory] = useState(false);
  const [memoryEditors, setMemoryEditors] = useState<Record<string, ResourceEditing>>({});
  const { run: runMemorySave, busy: memorySaving } = usePlatformAction();
  const [briefDrafts, setBriefDrafts] = useState<Record<string, BriefDraft | null>>({});
  const [opened, setOpened] = useState('');
  // A memory opened from a search hit survives the section change that resets the selection.
  const pendingOpen = useRef<string | null>(null);
  // Sub-views (tree, graph, records, search) return to the tab the user came from.
  // Records used to return to memory, so that stays the default when the page opens there.
  const lastPrimary = useRef<PrimarySection>(section === 'extractions' ? 'memories' : 'brief');
  if (isPrimary(section)) lastPrimary.current = section;
  const searchQuery = useSubmittedQuery(searchInput);
  const memoryQuery = useSubmittedQuery(memoryInput);
  usePageContext(embedded ? 'embedded-knowledge' : 'knowledge', { scope: section === 'extractions' && topicId === 'all' ? { kind: 'all' } : topicId ? { kind: 'topic', topicId } : { kind: 'inbox' }, section, pageState: { selectedId: opened, status: memoryStatus, query: section === 'memories' ? memoryQuery.submitted : searchQuery.submitted } });
  const knownTopics = [...topics, ...archivedTopics.filter((topic) => !topics.some((item) => item.id === topic.id))];
  const missing = !embedded && topicExplicit && topicId !== '' && !(section === 'extractions' && topicId === 'all') && topicsReady && !knownTopics.some((topic) => topic.id === topicId);
  const scope = scopeQuery(topicId);
  const editorScope = `${topicId}:${section}`;
  const activeEditor = memoryEditors[editorScope] ?? null;
  const locate = (nextSection: KnowledgeTab, nextTopic = topicId) => {
    if (nextSection !== 'extractions' && nextTopic === 'all') nextTopic = '';
    if (embedded) { setLocalTopic(nextTopic); setLocalSection(nextSection); return; }
    onLocate?.(nextSection, nextTopic);
  };
  const openEditor = (resource?: Resource) => {
    const editor: ResourceEditing = {
      id: crypto.randomUUID(),
      resource,
      draft: {
        title: resource?.title ?? '',
        content: resource?.content ?? '',
        kind: resource?.kind ?? 'fact',
        importance: resource?.importance ?? 3,
        labels: asLabels(resource?.labels).join(' '),
        origin: resource?.origin ?? 'manual',
        evidence: resource?.evidence ?? [],
        reason: '',
      },
    };
    setMemoryEditors((current) => {
      const existing = current[editorScope];
      return existing && existing.resource?.id === resource?.id ? current : { ...current, [editorScope]: editor };
    });
  };
  const updateEditorDraft = (patch: Partial<MemoryEditorDraft>) => {
    setMemoryEditors((current) => {
      const editor = current[editorScope];
      return editor && editor.id === activeEditor?.id
        ? { ...current, [editorScope]: { ...editor, draft: { ...editor.draft, ...patch } } }
        : current;
    });
  };
  const closeMemoryEditor = () => {
    setMemoryEditors((current) => {
      if (!activeEditor || current[editorScope]?.id !== activeEditor.id) return current;
      const next = { ...current };
      delete next[editorScope];
      return next;
    });
  };
  const saveMemoryEditor = (input: NonNullable<Command['input']>) => {
    if (!activeEditor) return;
    const { resource } = activeEditor;
    void runMemorySave(async () => {
      const command: Command = resource
        ? { kind: 'memory.update', targetId: resource.id, expectedRevision: resource.revision, input }
        : { kind: 'memory.create', input };
      const result = await submitCommands([command]);
      closeMemoryEditor();
      return result;
    });
  };
  const updateBriefDraft = (update: (current: BriefDraft | null) => BriefDraft | null) => setBriefDrafts((drafts) => ({ ...drafts, [topicId]: update(drafts[topicId] ?? null) }));
  useEffect(() => { if (embedded && initialTab) setLocalSection(initialTab); }, [embedded, initialTab]);
  useEffect(() => { setCursor(0); setOpened(pendingOpen.current ?? ''); pendingOpen.current = null; }, [topicId, section]);
  useEffect(() => { setCursor(0); }, [memoryQuery.submitted, searchQuery.submitted, memoryStatus]);
  const auto = useQuery({
    queryKey: ['auto-memory', topicId],
    queryFn: ({ signal }) => api<AutoMemoryState>(`/api/v1/knowledge/auto-memory?${scope}`, { signal }),
    enabled: !embedded && !missing && section !== 'extractions',
    refetchInterval: (query) => {
      if (document.visibilityState !== 'visible') return false;
      const name = query.state.data?.state;
      return name === 'queued' || name === 'running' ? 3000 : 15000;
    },
  });
  const refreshAuto = auto.refetch;
  useEffect(() => {
    const onChange = () => { if (document.visibilityState === 'visible') void refreshAuto(); };
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, [refreshAuto]);
  const onTabKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const order = primaryTabs.map(([value]) => value);
    const current = order.indexOf(section as typeof order[number]);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? order.length - 1 : event.key === 'ArrowRight' ? (Math.max(current, 0) + 1) % order.length : (Math.max(current, 0) + order.length - 1) % order.length;
    const target = order[next];
    locate(target);
    window.setTimeout(() => document.getElementById(`context-tab-${target}`)?.focus(), 0);
  };
  // The page search lives in the header; typing opens the search section, clearing returns to the previous tab.
  const changeSearch = (value: string) => {
    setSearchInput(value);
    if (!embedded && value.trim() && section !== 'search') locate('search');
  };
  const clearSearch = () => {
    setSearchInput('');
    setMobileSearch(false);
    if (section === 'search') locate(lastPrimary.current);
  };
  const openMemory = (id: string) => {
    pendingOpen.current = id;
    setSearchInput('');
    setMobileSearch(false);
    locate('memories');
  };
  const listName = topicId === 'all' ? t('page.allLists') : topicId ? knownTopics.find((topic) => topic.id === topicId)?.name ?? t('page.unknownList') : t('page.inbox');
  const brief = <BriefPanel key={topicId} variant={embedded ? 'embedded' : 'page'} topicId={topicId || null} draft={briefDrafts[topicId] ?? null} updateDraft={updateBriefDraft} />;
  const backToMain = () => locate(lastPrimary.current);
  const moreActions = !embedded && <>
    <DropdownMenuLabel className="ctx-menu-label">{t('page.wc.viewGroup')}</DropdownMenuLabel>
    <DropdownMenuRadioGroup value={section === 'tree' || section === 'graph' ? section : 'standard'} onValueChange={(value) => { if (value === 'tree' || value === 'graph') locate(value); else backToMain(); }}>
      <DropdownMenuRadioItem value="standard">{t('page.view.standard')}</DropdownMenuRadioItem>
      <DropdownMenuRadioItem value="tree">{t('page.view.tree')}</DropdownMenuRadioItem>
      <DropdownMenuRadioItem value="graph">{t('page.view.graph')}</DropdownMenuRadioItem>
    </DropdownMenuRadioGroup>
    <DropdownMenuSeparator />
    <DropdownMenuItem onSelect={() => locate('extractions')}>{t('page.extractionHistory')}</DropdownMenuItem>
    <DropdownMenuItem disabled={missing} onSelect={() => setOrganizing(true)}>{t('page.wc.organize')}</DropdownMenuItem>
    <DropdownMenuItem asChild><a href={`/api/v1/knowledge/export?${scope}`}>{t('page.exportScope')}</a></DropdownMenuItem>
  </>;
  const materialBrowser = <MaterialBrowser filterTarget={filterTarget} menuActions={moreActions} topicId={topicId || null} taskId={taskId} onCreate={() => openNewDocument('richdoc-v1', { topicId: topicId || null })} onEdit={(item) => openDocument({ resourceId: item.id, title: item.title })} />;
  const materials = embedded ? materialBrowser : <div className="min-w-0">
    {materialBrowser}
    <p className="ctx-foot">{t('page.wc.materialsFoot', { name: listName })}<a className="ctx-foot-link" href="#/library">{t('page.wc.openLibrary')}</a></p>
  </div>;
  const memories = <MemoryBrowser embedded={embedded} narrow={!embedded && narrow} topicId={topicId} scope={scope} cursor={cursor} setCursor={setCursor} status={memoryStatus} setStatus={(value) => { setMemoryStatus(value); setCursor(0); }} input={memoryInput} setInput={setMemoryInput} submitted={memoryQuery.submitted} onCompositionStart={memoryQuery.onCompositionStart} onCompositionEnd={memoryQuery.onCompositionEnd} opened={opened} setOpened={setOpened} activeEditor={activeEditor} openEditor={openEditor} closeEditor={closeMemoryEditor} onEditorDraftChange={updateEditorDraft} onEditorSave={saveMemoryEditor} editorSaving={memorySaving} auto={auto.data} onShowProposals={() => locate('brief')} onShowMaterials={() => locate('materials')} />;
  const search = <ContextSearch page={!embedded} topicId={topicId} scope={scope} cursor={cursor} setCursor={setCursor} input={searchInput} setInput={setSearchInput} submitted={searchQuery.submitted} history={searchHistory} onCompositionStart={searchQuery.onCompositionStart} onCompositionEnd={searchQuery.onCompositionEnd} onOpenMemory={embedded ? undefined : openMemory} />;
  const pendingCount = auto.data?.pendingProposalCount ?? 0;
  const progress = embedded ? brief : <div className="ctx-desk">
    <section className="ctx-brief-col" data-testid="context-brief" aria-label={t('page.tabs.brief')}>
      {brief}
    </section>
    <aside className="ctx-rail" data-testid="context-rail" aria-label={t('page.proposal.queue')}>
      <div className="ctx-rail-head"><h2 className="ctx-rail-title">{t('page.proposal.queue')}<span className="ctx-count">{pendingCount}</span></h2></div>
      <AutoStatus topicId={topicId} state={auto.data} error={auto.error} onRetry={() => void auto.refetch()} onOpenSettings={onOpenSettings} onShowRecords={() => locate('extractions')} />
      <div className="ctx-rail-list">
        {auto.isSuccess && pendingCount === 0 && <p className="ctx-muted ctx-proposal-empty">{t('page.wc.proposalEmpty')}</p>}
        <MemoryProposals topicId={topicId} scope={scope} count={pendingCount} />
      </div>
    </aside>
  </div>;
  const body = missing ? <p role="alert" className="ctx-error">{t('page.missingList')}</p> : section === 'extractions' ? <MemoryExtractionJobs filterTarget={filterTarget} menuActions={moreActions} topicId={topicId} /> : section === 'tree' ? <KnowledgeTree topicId={topicId || null} brief={brief} /> : section === 'graph' ? <KnowledgeGraph topicId={topicId || null} /> : section === 'search' ? search : section === 'materials' ? materials : section === 'memories' ? memories : progress;
  const filterGroups = section === 'memories' ? [{
    title: t('page.memory.statusLabel'), value: memoryStatus, clearValue: 'active',
    options: ['active', 'history', 'all'].map(value => ({ value, label: t(`page.memory.${value}`) })),
    onChange: (value: string) => { setMemoryStatus(value as MemoryStatus); setCursor(0); },
  }] : section === 'search' ? [{
    title: t('page.tabs.search'), value: searchHistory ? 'history' : 'current', clearValue: 'current',
    options: [{ value: 'current', label: t('page.search.currentOnly') }, { value: 'history', label: t('page.search.includeHistory') }],
    onChange: (value: string) => { setSearchHistory(value === 'history'); setCursor(0); },
  }] : [];
  const clearSectionFilters = () => { for (const group of filterGroups) group.onChange(group.clearValue); };
  if (embedded) {
    return <section className="work-context work-context-embed space-y-4">
      <div className="flex items-center justify-between gap-2">
        <div role="tablist" aria-label={t('page.embeddedTabs')} className="ctx-tabs" onKeyDown={onTabKey}>
          {([['materials', t('page.tabs.materials')], ['memories', t('page.tabs.memories')], ['brief', t('page.tabs.brief')], ['search', t('page.tabs.search')]] as const).map(([value, label]) => <Button variant="tab" size="bare" key={value} id={`context-tab-${value}`} type="button" role="tab" className="ctx-tab" aria-selected={section === value} tabIndex={section === value ? 0 : -1} onClick={() => locate(value)}>{label}</Button>)}
        </div>
        {filterGroups.length > 0 && <GroupedFilterMenu groups={filterGroups} onClear={clearSectionFilters} />}
      </div>
      {section === 'memories' && <p className="ctx-muted">{t('page.embeddedMemoryNote')}</p>}
      {body}
    </section>;
  }
  const subView = section === 'tree' || section === 'graph' || section === 'extractions';
  const searching = section === 'search';
  const searchMode = narrow && (mobileSearch || searching);
  const viewTitle = section === 'tree' ? t('page.view.tree') : section === 'graph' ? t('page.view.graph') : section === 'extractions' ? t('page.extractionHistory') : t('page.title');
  const searchField = <SearchField value={searchInput} onChange={changeSearch} onClear={clearSearch} showClear={Boolean(searchInput) || searching} autoFocus={searchMode && !searching} onCompositionStart={searchQuery.onCompositionStart} onCompositionEnd={searchQuery.onCompositionEnd} />;
  const sectionMenu = !missing && (section === 'materials' || section === 'extractions');
  const moreMenu = sectionMenu ? <div ref={setFilterTarget} className="min-w-0" /> : <GroupedFilterMenu label={t('page.more')} groups={filterGroups} onClear={clearSectionFilters}>
    {moreActions}
  </GroupedFilterMenu>;
  const headerActions = subView || searchMode ? moreMenu
      : narrow ? <><Button variant="ghost" size="icon" type="button" className="ctx-icon-btn" aria-label={t('page.search.label')} title={t('page.search.label')} onClick={() => setMobileSearch(true)}><Search aria-hidden="true" /></Button>{moreMenu}</>
        : <>{searchField}{moreMenu}</>;
  const nav = subView
    ? { back: { onClick: backToMain, label: t('page.wc.backLabel'), text: narrow ? undefined : t('page.title') } }
    : searchMode ? { back: { onClick: clearSearch, label: t('page.wc.searchExit') } } : undefined;
  const archived = knownTopics.filter((topic) => topic.archivedAt || (archivedTopics.some((item) => item.id === topic.id) && !topics.some((item) => item.id === topic.id)));
  const active = knownTopics.filter((topic) => !archived.includes(topic));
  const showTabs = !subView && !searching;
  return <section data-testid="work-context" className="work-context">
    <div className="work-context-frame">
      <div className="work-context-main">
        <PanelHeader data-testid="context-toolbar" className="ctx-head" nav={nav} actions={headerActions}>
          {searchMode ? searchField : <div className="ctx-title-row">
            <h1 className="ctx-title">{viewTitle}</h1>
            <span className="ctx-title-sep" aria-hidden="true">/</span>
            <ListSwitcher value={topicId} name={listName} active={active} archived={archived} allowAll={section === 'extractions'} missing={missing} onSelect={(value) => locate(section, value)} />
          </div>}
        </PanelHeader>
        {showTabs && <>
          <div role="tablist" aria-label={t('page.tabsLabel')} data-testid="context-tabs" className="ctx-tabs" onKeyDown={onTabKey}>
            {primaryTabs.map(([value, label]) => {
              const selected = section === value;
              const counted = value === 'brief' && pendingCount > 0;
              return <Button variant="tab" size="bare" key={value} id={`context-tab-${value}`} type="button" role="tab" className="ctx-tab" aria-selected={selected} aria-describedby={counted ? 'context-pending-count' : undefined} tabIndex={selected ? 0 : -1} onClick={() => locate(value)}>
                {label}{counted && <span className="ctx-tab-count" aria-hidden="true">{pendingCount}</span>}
              </Button>;
            })}
          </div>
          {pendingCount > 0 && <span id="context-pending-count" hidden>{t('page.wc.pendingCount', { count: pendingCount })}</span>}
        </>}
        <Surface tone="sheet" className="workspace-context-sheet" role={showTabs && isPrimary(section) ? 'tabpanel' : undefined} aria-labelledby={showTabs && isPrimary(section) ? `context-tab-${section}` : undefined}>{body}</Surface>
      </div>
    </div>
    <OrganizationDialog topicId={topicId || null} open={organizing} onOpenChange={setOrganizing} />
  </section>;
}

function ListSwitcher({ value, name, active, archived, allowAll, missing, onSelect }: { value: string; name: string; active: Topic[]; archived: Topic[]; allowAll: boolean; missing: boolean; onSelect: (topicId: string) => void }) {
  const { t } = useTranslation('knowledge');
  return <DropdownMenu modal={false}>
    <DropdownMenuTrigger asChild>
      <Button variant="ghost" type="button" className="ctx-list-trigger" aria-label={t('page.wc.listSwitch', { name })}>
        <span className="ctx-list-trigger-name">{name}</span><ChevronDown aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="start" className="ctx-list-menu">
      <DropdownMenuRadioGroup value={value || INBOX_VALUE} onValueChange={(next) => onSelect(next === INBOX_VALUE ? '' : next)}>
        {allowAll && <DropdownMenuRadioItem value="all">{t('page.allLists')}</DropdownMenuRadioItem>}
        <DropdownMenuRadioItem value={INBOX_VALUE}>{t('page.inbox')}</DropdownMenuRadioItem>
        {missing && <DropdownMenuRadioItem value={value}>{t('page.unknownList')}</DropdownMenuRadioItem>}
        {active.map((topic) => <DropdownMenuRadioItem key={topic.id} value={topic.id}>{topic.name}</DropdownMenuRadioItem>)}
        {archived.length > 0 && <>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="ctx-menu-label">{t('page.wc.archivedGroup')}</DropdownMenuLabel>
          {archived.map((topic) => <DropdownMenuRadioItem key={topic.id} value={topic.id}>{topic.name}</DropdownMenuRadioItem>)}
        </>}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function SearchField({ value, onChange, onClear, showClear, autoFocus, onCompositionStart, onCompositionEnd }: { value: string; onChange: (value: string) => void; onClear: () => void; showClear: boolean; autoFocus?: boolean; onCompositionStart: () => void; onCompositionEnd: () => void }) {
  const { t } = useTranslation('knowledge');
  return <span className="ctx-search">
    <Search aria-hidden="true" className="ctx-search-icon" />
    <Input type="search" aria-label={t('page.search.label')} placeholder={t('page.wc.searchPlaceholder')} autoFocus={autoFocus} value={value}
      onChange={(event) => onChange(event.target.value)} onCompositionStart={onCompositionStart} onCompositionEnd={onCompositionEnd}
      onKeyDown={(event) => { if (event.key === 'Escape' && !event.nativeEvent.isComposing) { event.preventDefault(); onClear(); } }} />
    {showClear && <Button variant="ghost" size="icon-sm" type="button" className="ctx-search-clear" aria-label={t('page.wc.searchClear')} title={t('page.wc.searchClear')} onClick={onClear}><X aria-hidden="true" /></Button>}
  </span>;
}

function AutoStatus({ topicId, state, error, onRetry, onOpenSettings, onShowRecords }: { topicId: string; state?: AutoMemoryState; error: Error | null; onRetry: () => void; onOpenSettings?: () => void; onShowRecords: () => void }) {
  const { t } = useTranslation('knowledge');
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [showReason, setShowReason] = useState(false);
  const runId = useRef<string | null>(null);
  const retryId = useRef<string | null>(null);
  const refresh = () => client.invalidateQueries({ queryKey: ['auto-memory', topicId] });
  const run = async () => {
    if (!runId.current) runId.current = crypto.randomUUID();
    setBusy(true);
    setNotice('');
    try {
      const result = await api<{ accepted?: boolean; reason?: string }>('/api/v1/knowledge/auto-memory/run', { method: 'POST', body: json({ topicId: topicId || null, requestId: runId.current }) });
      if (result?.accepted === false && result.reason === 'NO_CHANGES') setNotice(t('page.auto.noChanges'));
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : t('page.auto.notStarted'));
    } finally {
      runId.current = null;
      setBusy(false);
      await refresh();
    }
  };
  const toggle = async () => {
    if (!state) return;
    setBusy(true);
    setNotice('');
    try {
      await api('/api/v1/knowledge/auto-memory', { method: 'PATCH', body: json({ topicId: topicId || null, enabled: !state.enabled, expectedRevision: state.revision }) });
    } catch (caught) {
      setNotice(caught instanceof ApiError ? caught.message : t('page.auto.settingsNotSaved'));
    } finally {
      setBusy(false);
      await refresh();
    }
  };
  const retry = async () => {
    if (!state?.latestJob || state.latestJob.status !== 'failed') return;
    if (!retryId.current) retryId.current = crypto.randomUUID();
    setBusy(true);
    setNotice('');
    try {
      await api(`/api/v1/knowledge/auto-memory/jobs/${state.latestJob.id}/retry`, { method: 'POST', body: json({ requestId: retryId.current }) });
    } catch (caught) {
      setNotice(caught instanceof Error ? caught.message : t('page.auto.retryNotStarted'));
    } finally {
      retryId.current = null;
      setBusy(false);
      await refresh();
    }
  };
  const label = state ? t(`page.wc.autoStates.${state.state}`) : t('page.wc.autoStates.loading');
  const failedCount = state?.failedSourceCount ?? 0;
  const statusText = state && state.state !== 'failed' && failedCount > 0 ? t('page.wc.autoFailure', { label, count: failedCount }) : label;
  const failed = state?.state === 'failed' || failedCount > 0;
  const warn = failed || state?.state === 'unconfigured';
  const canRetryJob = state?.latestJob?.status === 'failed';
  // Only one state-specific action stays visible; the rest live in the menu.
  const primary = error
    ? <Button variant="outline" size="sm" type="button" onClick={onRetry}>{t('page.auto.retry')}</Button>
    : canRetryJob
      ? <Button variant="outline" size="sm" type="button" disabled={busy} onClick={() => { setShowReason(false); void retry(); }}>{t('page.auto.retry')}</Button>
      : state?.state === 'unconfigured'
        ? <Button variant="outline" size="sm" type="button" onClick={onOpenSettings}>{t('page.auto.configureModel')}</Button>
        : state?.state === 'disabled'
          ? <Button variant="outline" size="sm" type="button" disabled={busy} onClick={() => void toggle()}>{t('page.wc.autoEnable')}</Button>
          : null;
  return <section data-testid="context-auto-status" className="ctx-auto" aria-label={t('page.auto.label')}>
    <div className="ctx-auto-row">
      <p className={warn ? 'ctx-auto-text ctx-warning-text' : 'ctx-auto-text'} title={t('page.auto.description')}>{statusText}</p>
      {primary}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" type="button" className="ctx-icon-btn ctx-icon-btn-sm" aria-label={t('page.wc.autoMenu')} title={t('page.wc.autoMenu')}><Ellipsis aria-hidden="true" /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="ctx-menu">
          <DropdownMenuItem disabled={busy || !state || state.state === 'disabled' || state.state === 'archived' || state.state === 'unconfigured'} onSelect={() => void run()}>{t('page.auto.extractNow')}</DropdownMenuItem>
          {state?.state !== 'disabled' && <DropdownMenuItem disabled={busy || !state || state.state === 'archived'} onSelect={() => void toggle()}>{state?.enabled === false ? t('page.auto.enable') : t('page.auto.pause')}</DropdownMenuItem>}
          {failed && <DropdownMenuItem onSelect={() => setShowReason((value) => !value)}>{t('page.wc.autoViewFailure')}</DropdownMenuItem>}
          <DropdownMenuItem onSelect={onShowRecords}>{t('page.extractionHistory')}</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
    {error && <p role="alert" className="ctx-error">{error.message}</p>}
    {notice && <p role="alert" className="ctx-error">{notice}</p>}
    {showReason && failed && <p className="ctx-error">{state?.latestJob?.errorMessage || state?.latestJob?.errorCode || t('page.auto.failed')}</p>}
  </section>;
}

function MemoryProposals({ topicId, scope, count }: { topicId: string; scope: string; count: number }) {
  const [cursor, setCursor] = useState(0);
  const query = useQuery({
    queryKey: ['auto-memory-proposals', topicId, cursor],
    queryFn: ({ signal }) => api<PageResult<ProposalItem>>(`/api/v1/knowledge/auto-memory/proposals?${scope}&cursor=${cursor}&limit=20`, { signal }),
    enabled: count > 0,
  });
  useEffect(() => { setCursor(0); }, [topicId]);
  if (!count || !query.data?.items.length) return null;
  return <div>
    {query.data.items.map((proposal) => <ProposalCard key={proposal.id} topicId={topicId} proposal={proposal} />)}
    <Pager testId="context-pagination" cursor={cursor} nextCursor={query.data.nextCursor} onPrevious={() => setCursor(Math.max(0, cursor - 20))} onNext={(next) => setCursor(next)} />
  </div>;
}

function ProposalCard({ topicId, proposal }: { topicId: string; proposal: ProposalItem }) {
  const { t } = useTranslation('knowledge');
  const client = useQueryClient();
  const commands = parseStored<Command[]>(proposal.commands, []);
  const command = commands.find((item) => item.kind.startsWith('memory.')) ?? commands[0];
  const input = command?.input ?? {};
  const evidence = Array.isArray(input.evidence) ? input.evidence as Evidence[] : [];
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(String(input.title ?? ''));
  const [content, setContent] = useState(String(input.content ?? ''));
  const [reason, setReason] = useState(String(input.reason ?? ''));
  const editButton = useRef<HTMLButtonElement>(null);
  const refresh = async () => {
    await Promise.all([
      client.invalidateQueries({ queryKey: ['brief', topicId || null] }),
      client.invalidateQueries({ queryKey: ['knowledge', 'memories', topicId] }),
      client.invalidateQueries({ queryKey: ['knowledge', 'memories-probe', topicId] }),
      client.invalidateQueries({ queryKey: ['auto-memory', topicId] }),
      client.invalidateQueries({ queryKey: ['auto-memory-proposals', topicId] }),
      client.invalidateQueries({ queryKey: ['knowledge-tree', topicId || null] }),
      client.invalidateQueries({ queryKey: ['knowledge-graph', topicId || null] }),
    ]);
  };
  const approve = async (revision: number) => {
    await api(`/api/v1/proposals/${proposal.id}/approve`, { method: 'POST', body: json({ expectedRevision: revision, requestId: crypto.randomUUID() }) });
    setEditing(false);
    await refresh();
  };
  const confirm = async () => {
    setBusy(true);
    setError('');
    try { await approve(proposal.revision); }
    catch (caught) { setError(caught instanceof Error ? caught.message : t('page.proposal.confirmFailed')); }
    finally { setBusy(false); }
  };
  const reject = async () => {
    setBusy(true);
    setError('');
    try {
      await api(`/api/v1/proposals/${proposal.id}/reject`, { method: 'POST', body: json({ expectedRevision: proposal.revision }) });
      await refresh();
    } catch (caught) { setError(caught instanceof Error ? caught.message : t('page.proposal.rejectFailed')); }
    finally { setBusy(false); }
  };
  const saveAndConfirm = async () => {
    setBusy(true);
    setError('');
    try {
      const next = commands.map((item) => item === command ? { ...item, input: { ...item.input, title, content, reason } } : item);
      const dirty = json(next) !== json(commands);
      const saved = dirty ? await api<{ revision: number }>(`/api/v1/proposals/${proposal.id}`, { method: 'PATCH', body: json({ expectedRevision: proposal.revision, commands: next }) }) : proposal;
      await approve(saved.revision);
    } catch (caught) { setError(caught instanceof Error ? caught.message : t('page.proposal.confirmFailed')); }
    finally { setBusy(false); }
  };
  const actionKind = proposalActionKinds.find((kind) => kind === command?.kind);
  const action = actionKind ? t(`page.proposal.actions.${actionKind}`) : t('page.proposal.suggestion');
  const titleText = String(input.title ?? '');
  const bodyText = String(input.content ?? '').trim();
  const reasonText = String(input.reason ?? '').trim();
  return <article data-testid={`context-proposal-${proposal.id}`} className="ctx-proposal">
    {/* The title opens the body, reason and evidence; there is no separate evidence button. */}
    <Disclosure>
      <DisclosureTrigger className="ctx-proposal-sum">
        <span className="ctx-proposal-kind">{action}</span>
        <span className="ctx-proposal-title">{titleText}</span>
      </DisclosureTrigger>
      <div className="ctx-proposal-more">
        {bodyText && <BodyText text={String(input.content ?? '')} className="ctx-body" />}
        {reasonText && <p className="ctx-muted">{t('page.proposal.reasonLine', { reason: reasonText })}</p>}
        {evidence.map((ref) => <p key={`${ref.type}:${ref.id}:${ref.revision}`} className="ctx-muted">{t('page.evidence', { type: ref.type, id: ref.id, revision: ref.revision })}<ChatEvidenceLink citation={{ ...ref, topicId: topicId || null }} /></p>)}
        {!evidence.length && <p className="ctx-muted">{t('page.proposal.noEvidence')}</p>}
      </div>
    </Disclosure>
    <div className="ctx-actions ctx-proposal-actions">
      <Button variant="default" size="sm" type="button" disabled={busy} onClick={() => void confirm()}>{t('page.proposal.confirm')}</Button>
      <Button variant="outline" size="sm" ref={editButton} type="button" disabled={busy} onClick={() => setEditing(true)}>{t('page.proposal.editConfirm')}</Button>
      <Button variant="ghost" size="sm" type="button" disabled={busy} onClick={() => void reject()}>{t('page.proposal.reject')}</Button>
    </div>
    {error && <p role="alert" className="ctx-error">{error}</p>}
    <Dialog open={editing} onOpenChange={setEditing}>
      <DialogContent className="flex max-h-[calc(100dvh-48px)] w-[min(640px,calc(100vw-32px))] max-w-none flex-col overflow-y-auto" aria-describedby={undefined} onCloseAutoFocus={(event) => { event.preventDefault(); editButton.current?.focus(); }}>
        <DialogHeader><DialogTitle>{t('page.proposal.editConfirm')}</DialogTitle></DialogHeader>
        <label className="ctx-body">{t('page.proposal.title')}<Input aria-label={t('page.proposal.titleLabel')} className="ctx-field mt-1" value={title} onChange={(event) => setTitle(event.target.value)} /></label>
        <label className="ctx-body">{t('page.proposal.body')}<Textarea aria-label={t('page.proposal.body')} className="ctx-field mt-1" value={content} onChange={(event) => setContent(event.target.value)} /></label>
        <label className="ctx-body">{t('page.proposal.reason')}<Input aria-label={t('page.proposal.reasonLabel')} className="ctx-field mt-1" value={reason} onChange={(event) => setReason(event.target.value)} /></label>
        {error && <p role="alert" className="ctx-error">{error}</p>}
        <div className="ctx-actions"><Button variant="outline" type="button" className="ctx-btn" onClick={() => setEditing(false)}>{t('page.proposal.cancel')}</Button><Button variant="default" type="button" className="ctx-btn ctx-btn-primary" disabled={busy || !title.trim() || !content.trim()} onClick={() => void saveAndConfirm()}>{t('page.proposal.confirm')}</Button></div>
      </DialogContent>
    </Dialog>
  </article>;
}

function Pager({ testId, cursor, nextCursor, onPrevious, onNext }: { testId: string; cursor: number; nextCursor: number | null; onPrevious: () => void; onNext: (cursor: number) => void }) {
  const { t } = useTranslation('knowledge');
  if (cursor === 0 && nextCursor == null) return null;
  return <div data-testid={testId} className="ctx-actions">
    <Button variant="outline" type="button" className="ctx-btn" disabled={!cursor} onClick={onPrevious}>{t('page.pager.previous')}</Button>
    <Button variant="outline" type="button" className="ctx-btn" disabled={nextCursor == null} onClick={() => { if (nextCursor != null) onNext(nextCursor); }}>{t('page.pager.next')}</Button>
  </div>;
}

function MemoryReading({ item, resource, openEditor, showTitle = false }: { item: Resource; resource: Resource; openEditor: (resource?: Resource) => void; showTitle?: boolean }) {
  const { t } = useTranslation('knowledge');
  return <>
    {showTitle && <h2 className="ctx-detail-title">{resource.title}</h2>}
    <BodyText text={resource.content ?? ''} className="ctx-body" />
    {resource.uri && <a className="ctx-body underline" href={resource.uri} target="_blank" rel="noreferrer">{t('page.memory.viewSource')}</a>}
    <div className="ctx-actions mt-3">
      <Button variant="outline" type="button" className="ctx-btn" onClick={() => openEditor(resource)}>{t('page.memory.edit')}</Button>
      {item.status === 'active' && <RetireButton item={item} />}
    </div>
    <Disclosure>
      <DisclosureTrigger>{t('page.memory.historyDetails')}</DisclosureTrigger>
      {resource.evidence?.map((ref) => <p key={`${ref.type}:${ref.id}`} className="ctx-muted">{t('page.evidence', { type: ref.type, id: ref.id, revision: ref.revision })}<ChatEvidenceLink citation={{ ...ref, topicId: resource.topicId }} /></p>)}
      {resource.versions?.map((version) => {
        const reason = version.reason ?? t('page.memory.savedOriginal');
        return <div key={version.revision} className="mt-3 border-t pt-2"><p className="ctx-muted">{version.importance ? t('page.memory.versionWithImportance', { revision: version.revision, reason, importance: version.importance }) : t('page.memory.version', { revision: version.revision, reason })}</p><BodyText text={version.content} className="ctx-body" />{(version.evidence as Evidence[] | undefined)?.map(ref => <ChatEvidenceLink key={ref.id} citation={{ ...ref, topicId: resource.topicId }} />)}</div>;
      })}
    </Disclosure>
  </>;
}

type MemoryEditorDraft = { title: string; content: string; kind: string; importance: number; labels: string; origin: string; evidence: Evidence[]; reason: string };

function MemoryBrowser({ embedded, narrow, topicId, scope, cursor, setCursor, status, setStatus, input, setInput, submitted, onCompositionStart, onCompositionEnd, opened, setOpened, activeEditor, openEditor, closeEditor, onEditorDraftChange, onEditorSave, editorSaving, auto, onShowProposals, onShowMaterials }: {
  embedded: boolean;
  /** Phone layout: the list and the selected memory are separate screens. */
  narrow: boolean;
  topicId: string;
  scope: string;
  cursor: number;
  setCursor: (cursor: number) => void;
  status: MemoryStatus;
  setStatus: (status: MemoryStatus) => void;
  input: string;
  setInput: (value: string) => void;
  submitted: string;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  opened: string;
  setOpened: (id: string) => void;
  activeEditor: ResourceEditing | null;
  openEditor: (resource?: Resource) => void;
  closeEditor: () => void;
  onEditorDraftChange: (patch: Partial<MemoryEditorDraft>) => void;
  onEditorSave: (input: NonNullable<Command['input']>) => void;
  editorSaving: boolean;
  auto?: AutoMemoryState;
  onShowProposals: () => void;
  onShowMaterials: () => void;
}) {
  const { t } = useTranslation('knowledge');
  const list = useQuery({
    queryKey: ['knowledge', 'memories', topicId, cursor, status, submitted],
    queryFn: ({ signal }) => api<PageResult<Resource>>(`/api/v1/knowledge/memories?${scope}&cursor=${cursor}&status=${status}&q=${encodeURIComponent(submitted)}&limit=${PAGE_SIZE}`, { signal }),
    retry: false,
  });
  const probe = useQuery({
    queryKey: ['knowledge', 'memories-probe', topicId],
    queryFn: ({ signal }) => api<PageResult<Resource>>(`/api/v1/knowledge/memories?${scope}&cursor=0&status=all&q=&limit=1`, { signal }),
    retry: false,
  });
  const detail = useQuery({ queryKey: ['knowledge', 'memories', opened], queryFn: ({ signal }) => api<Resource>(`/api/v1/knowledge/memories/${opened}`, { signal }), enabled: Boolean(opened), retry: false });
  const failed = list.error || probe.error;
  const trueEmpty = !failed && !input.trim() && !submitted && probe.isSuccess && (probe.data?.total ?? 0) === 0;
  const searchMiss = !failed && Boolean(submitted) && list.isSuccess && (list.data?.total ?? 0) === 0;
  const filteredEmpty = !failed && !submitted && status === 'active' && list.isSuccess && (list.data?.total ?? 0) === 0 && (probe.data?.total ?? 0) > 0;
  const resource = detail.data;
  const items = list.data?.items ?? [];
  // A memory opened from search may sit outside the current filter or page; its detail still shows.
  const selected = items.find((item) => item.id === opened) ?? (resource?.id === opened ? resource : undefined);
  const showList = !failed && !trueEmpty && !searchMiss && !filteredEmpty && items.length > 0;
  const emptyAction = (auto?.pendingProposalCount ?? 0) > 0
    ? <Button variant="outline" type="button" className="ctx-btn" onClick={onShowProposals}>{t('page.memory.viewProposals')}</Button>
    : (auto?.pendingSourceCount ?? 0) > 0
      ? null
      : <Button variant="outline" type="button" className="ctx-btn" onClick={onShowMaterials}>{t('page.memory.addMaterials')}</Button>;
  const editor = activeEditor && <MemoryEditor key={activeEditor.id} resource={activeEditor.resource} topicId={topicId || null} draft={activeEditor.draft} busy={editorSaving} onDraftChange={onEditorDraftChange} onSave={onEditorSave} onClose={closeEditor} />;
  const reading = selected && resource?.id === selected.id
    ? <MemoryReading item={selected} resource={resource} openEditor={openEditor} showTitle={narrow} />
    : <p className={detail.error ? 'ctx-error' : 'ctx-muted'} role={detail.error ? 'alert' : undefined}>{detail.error ? detail.error.message : opened ? t('page.memory.reading') : t('page.memory.pick')}</p>;
  if (narrow && opened && !failed) return <div className="ctx-stack">
    <PanelHeader as="div" nav={{ back: { onClick: () => setOpened(''), label: t('page.wc.memoryBackLabel'), text: t('page.wc.memoryBack') } }} />
    {editor}
    <article className="ctx-mem-detail ctx-mem-detail-page">{reading}</article>
  </div>;
  return <div className="ctx-stack">
    {!trueEmpty && <div className="ctx-sheet-bar">
      <Input aria-label={t('page.memory.searchLabel')} className="ctx-field ctx-mem-search" placeholder={t('page.memory.searchPlaceholder')} value={input} onChange={(event) => setInput(event.target.value)} onCompositionStart={onCompositionStart} onCompositionEnd={onCompositionEnd} />
      {(list.data?.total ?? 0) > 0 && <span className="ctx-muted">{t('page.memory.results', { count: list.data?.total ?? 0 })}</span>}
      <div className="ctx-sheet-end"><Button variant="default" type="button" className="ctx-btn ctx-btn-primary" onClick={() => openEditor()}>{t('page.memory.addManual')}</Button></div>
    </div>}
    {editor}
    {failed && <div role="alert" className="ctx-error"><p>{(list.error ?? probe.error)?.message}</p><Button variant="outline" type="button" className="ctx-btn" onClick={() => { void list.refetch(); void probe.refetch(); }}>{t('page.memory.retry')}</Button></div>}
    {trueEmpty && <Surface as="div" tone="card" data-testid="context-memory-empty" className="ctx-card ctx-empty">
      <h2 className="ctx-empty-title">{t('page.memory.emptyTitle')}</h2>
      <p className="ctx-empty-copy">{t('page.memory.emptyCopy')}</p>
      <div className="ctx-actions">
        {!embedded && emptyAction}
        {!embedded && (auto?.pendingProposalCount ?? 0) === 0 && (auto?.pendingSourceCount ?? 0) > 0 && <RunNow topicId={topicId} />}
        <Button variant="default" type="button" className="ctx-btn ctx-btn-primary" onClick={() => openEditor()}>{t('page.memory.addManual')}</Button>
      </div>
    </Surface>}
    {searchMiss && <Surface as="div" tone="card" className="ctx-card"><p>{t('page.memory.noMatch')}</p><Button variant="outline" type="button" className="ctx-btn" onClick={() => setInput('')}>{t('page.memory.clearSearch')}</Button></Surface>}
    {filteredEmpty && <Surface as="div" tone="card" className="ctx-card"><p>{t('page.memory.noActive')}</p><Button variant="outline" type="button" className="ctx-btn" onClick={() => setStatus('history')}>{t('page.memory.viewHistory')}</Button></Surface>}
    {showList && <div className="ctx-memory-split">
      <div className="ctx-mem-list">
        {items.map((item) => <div key={item.id} className="ctx-mem-row"><MemorySummary memory={item} selected={opened === item.id} onSelect={() => setOpened(opened === item.id ? '' : item.id)} /></div>)}
      </div>
      {!narrow && <article className="ctx-mem-detail">{reading}</article>}
    </div>}
    {!failed && !trueEmpty && <Pager testId="context-pagination" cursor={cursor} nextCursor={list.data?.nextCursor ?? null} onPrevious={() => setCursor(Math.max(0, cursor - PAGE_SIZE))} onNext={setCursor} />}
  </div>;
}

function RunNow({ topicId }: { topicId: string }) {
  const { t } = useTranslation('knowledge');
  const client = useQueryClient();
  const [error, setError] = useState('');
  const requestId = useRef<string | null>(null);
  return <>
    <Button variant="outline" type="button" className="ctx-btn" onClick={() => void (async () => {
      if (!requestId.current) requestId.current = crypto.randomUUID();
      setError('');
      try {
        await api('/api/v1/knowledge/auto-memory/run', { method: 'POST', body: json({ topicId: topicId || null, requestId: requestId.current }) });
        await client.invalidateQueries({ queryKey: ['auto-memory', topicId] });
      } catch (caught) { setError(caught instanceof Error ? caught.message : t('page.memory.notStarted')); }
      finally { requestId.current = null; }
    })()}>{t('page.auto.extractNow')}</Button>
    {error && <p role="alert" className="ctx-error">{error}</p>}
  </>;
}

function RetireButton({ item }: { item: Resource }) {
  const { t } = useTranslation('knowledge');
  const { run, busy } = usePlatformAction();
  return <Button variant="outline" type="button" className="ctx-btn" disabled={busy} onClick={() => void run(() => submitCommands([{ kind: 'memory.retire', targetId: item.id, expectedRevision: item.revision, input: { reason: '用户将该记忆设为历史' } }]), t('page.memory.retired'))}>{t('page.memory.makeHistory')}</Button>; // i18n-ignore
}

function ContextSearch({ page, topicId, scope, cursor, setCursor, input, setInput, submitted, history, onCompositionStart, onCompositionEnd, onOpenMemory }: {
  /** On the work-context page the input lives in the page header; the embedded dialog keeps its own. */
  page: boolean;
  topicId: string;
  scope: string;
  cursor: number;
  setCursor: (cursor: number) => void;
  input: string;
  setInput: (value: string) => void;
  submitted: string;
  history: boolean;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onOpenMemory?: (id: string) => void;
}) {
  const { t } = useTranslation('knowledge');
  const hits = useQuery({
    queryKey: ['knowledge-search', topicId, submitted, history, cursor],
    queryFn: ({ signal }) => api<PageResult<{ type: string; id: string; revision: number; title: string; snippet: string; status: string }>>(`/api/v1/knowledge/search?${scope}&q=${encodeURIComponent(submitted)}&includeHistory=${history}&cursor=${cursor}&limit=40`, { signal }),
    enabled: Boolean(submitted),
    retry: false,
  });
  return <div className="ctx-stack" aria-label={page ? t('page.tabs.search') : undefined} role={page ? 'region' : undefined}>
    {page
      ? <div className="ctx-sheet-bar">
        {submitted && hits.isSuccess && <span className="ctx-muted">{t('page.wc.searchTotal', { query: submitted, count: hits.data.total })}</span>}
        {!narrowHint() && <span className="ctx-sheet-end ctx-muted">{t('page.wc.searchEsc')}</span>}
      </div>
      : <div className="ctx-actions">
        <Input aria-label={t('page.search.label')} className="ctx-field max-w-md" placeholder={t('page.search.placeholder')} value={input} onChange={(event) => setInput(event.target.value)} onCompositionStart={onCompositionStart} onCompositionEnd={onCompositionEnd} />
      </div>}
    {page && !submitted && !input.trim() && <p className="ctx-muted">{t('page.wc.searchPrompt')}</p>}
    {hits.error && <p role="alert" className="ctx-error">{hits.error.message}<Button variant="outline" type="button" className="ctx-btn" onClick={() => void hits.refetch()}>{t('page.search.retry')}</Button></p>}
    {submitted && hits.isSuccess && hits.data.total === 0 && <p>{t('page.search.noMatch')}{page && !history && <span className="ctx-muted"> {t('page.wc.searchHint')}</span>}</p>}
    <div className="ctx-stack">{hits.data?.items.map((hit) => <Surface as="article" tone="card" key={`${hit.type}:${hit.id}:${hit.revision}`} className="ctx-card"><h2 className="ctx-section-title">{hit.type === 'material'
      ? <Button variant="link" size="bare" onClick={() => openDocument({ resourceId: hit.id, revision: hit.revision, title: hit.title })}>{hit.title}</Button>
      : hit.type === 'memory' && onOpenMemory
        ? <Button variant="link" size="bare" onClick={() => onOpenMemory(hit.id)}>{hit.title}</Button>
        : hit.title}</h2><BodyText text={hit.snippet} className="ctx-body" /><p className="ctx-muted">{t(`page.search.hit.${hit.type === 'material' ? 'material' : hit.type === 'memory' ? 'memory' : 'task'}`, { revision: hit.revision, status: hit.status })}</p></Surface>)}</div>
    <Pager testId="context-pagination" cursor={cursor} nextCursor={hits.data?.nextCursor ?? null} onPrevious={() => setCursor(Math.max(0, cursor - 40))} onNext={setCursor} />
  </div>;
}

/** Touch screens have no Escape key, so the Esc hint is only shown with a fine pointer. */
function narrowHint() {
  return typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches;
}

function MemoryEditor({ resource, topicId, draft, busy, onDraftChange: set, onSave, onClose }: {
  resource?: Resource;
  topicId: string | null;
  draft: MemoryEditorDraft;
  busy: boolean;
  onDraftChange: (patch: Partial<MemoryEditorDraft>) => void;
  onSave: (input: NonNullable<Command['input']>) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation('knowledge');
  const { title, content, kind, importance, labels, origin, evidence, reason } = draft;
  return <Surface as="form" tone="card" className="ctx-card ctx-stack" onSubmit={(event) => {
    event.preventDefault();
    if (busy || !title.trim() || !content.trim()) return;
    const input = { title: title.trim(), content, kind, evidence, reason: reason || (resource ? '用户修订' : '人工记录'), importance, labels: labels.split(/[\s,，]+/).map((label) => label.trim()).filter(Boolean), origin, ...(!resource ? { topicId } : {}) }; // i18n-ignore
    onSave(input);
  }}><fieldset className="ctx-stack" disabled={busy}>
    <h2 className="ctx-section-title">{t(resource ? 'page.editor.editMemory' : 'page.editor.createMemory')}</h2>
    <Input aria-label={t('page.editor.memoryTitle')} className="ctx-field" placeholder={t('page.editor.titlePlaceholder')} value={title} onChange={(event) => set({ title: event.target.value })} required />
    <NativeSelect aria-label={t('page.editor.memoryKind')} className="ctx-select" disabled={resource?.kind === 'crystal'} value={kind} onChange={(event) => set({ kind: event.target.value })}>{(resource?.kind === 'crystal' ? ['crystal'] : memoryKindKeys.filter((value) => value !== 'crystal')).map((value) => <option key={value} value={value}>{t(`memoryView.kinds.${value}`)}</option>)}</NativeSelect>
    <div className="ctx-actions"><Stars value={importance} onChange={(value) => set({ importance: value })} /><NativeSelect aria-label={t('page.editor.origin')} className="ctx-select" value={origin} onChange={(event) => set({ origin: event.target.value })}>{originKeys.map((value) => <option key={value} value={value}>{t(`memoryView.origins.${value}`)}</option>)}</NativeSelect><Input aria-label={t('page.editor.tags')} className="ctx-field max-w-sm" placeholder={t('page.editor.tagsPlaceholder')} value={labels} onChange={(event) => set({ labels: event.target.value })} /></div>
    <Textarea aria-label={t('page.editor.memoryBody')} className="ctx-field" placeholder={t('page.editor.memoryBodyPlaceholder')} value={content} onChange={(event) => set({ content: event.target.value })} rows={5} />
    <ContextPicker topicId={topicId} selected={evidence} onChange={(value) => set({ evidence: value })} /><Input aria-label={t('page.editor.reason')} className="ctx-field" placeholder={t('page.editor.reasonPlaceholder')} value={reason} onChange={(event) => set({ reason: event.target.value })} />
    <div className="ctx-actions"><Button variant="outline" type="button" className="ctx-btn" disabled={busy} onClick={onClose}>{t('page.editor.cancel')}</Button><Button variant="default" className="ctx-btn ctx-btn-primary" disabled={busy || !title.trim() || !content.trim()}>{t('page.editor.saveMemory')}</Button></div>
  </fieldset></Surface>;
}

function BriefPanel({ variant, topicId, draft, updateDraft }: { variant: 'page' | 'embedded'; topicId: string | null; draft: BriefDraft | null; updateDraft: (update: (current: BriefDraft | null) => BriefDraft | null) => void }) {
  const { t } = useTranslation('knowledge');
  const query = useQuery({ queryKey: ['brief', topicId], queryFn: ({ signal }) => api<any>(`/api/v1/knowledge/brief?topicId=${topicId ?? 'inbox'}`, { signal }) });
  const { run, busy } = usePlatformAction();
  async function save() {
    if (!draft) return;
    const submitted = draft;
    await run(async () => {
      const result = await api<{ revision: number }>('/api/v1/knowledge/brief', { method: 'PUT', body: json({ topicId, expectedVersion: submitted.revision, manualNotes: submitted.notes }) });
      updateDraft((current) => current === submitted ? null : current?.revision === submitted.revision ? { ...current, revision: result.revision } : current);
      return result;
    });
  }
  const content = query.data?.content ? <BodyText text={query.data.content} format="markdown" components={{ h1: ({ children }) => nodeText(children).trim() === '当前简报' ? null : <h2 className="ctx-section-title">{children}</h2> }} /> : <p className="ctx-muted">{t('page.brief.preparing')}</p>; // i18n-ignore
  if (variant === 'embedded') return <div className="ctx-stack">{query.error && <p role="alert" className="ctx-error">{query.error.message}</p>}<Surface as="div" tone="card" className="ctx-card ctx-brief">{content}</Surface><label className="ctx-body">{t('page.brief.pinnedNotes')}<Textarea className="ctx-field mt-2" aria-label={t('page.brief.pinnedNotesLabel')} disabled={!query.data} value={draft?.notes ?? query.data?.manualNotes ?? ''} onChange={(event) => { const notes = event.target.value; updateDraft((current) => ({ notes, revision: current?.revision ?? query.data.revision })); }} /></label><Button variant="default" className="ctx-btn ctx-btn-primary" disabled={busy || draft === null} onClick={() => void save()}>{t('page.brief.savePinnedNotes')}</Button></div>;
  const notes = String(query.data?.manualNotes ?? '');
  const updated = query.data?.generatedAt ? relativeTime(query.data.generatedAt) : '';
  return <div className="ctx-brief-page">
    {query.error && <p role="alert" className="ctx-error">{query.error.message}</p>}
    <p className="ctx-muted ctx-brief-meta">{updated ? t('page.wc.briefMeta', { time: updated }) : t('page.wc.briefSource')}</p>
    <div className="ctx-brief">{content}</div>
    {/* Pinned notes read as text; editing keeps the per-list draft so a late save never overwrites newer input. */}
    <div className="ctx-pinned">
      {draft !== null
        ? <>
          <p className="ctx-pinned-title">{t('page.brief.pinnedNotes')}</p>
          <Textarea className="ctx-field" aria-label={t('page.brief.pinnedNotesLabel')} value={draft.notes} onChange={(event) => { const value = event.target.value; updateDraft((current) => ({ notes: value, revision: current?.revision ?? query.data.revision })); }} />
          <div className="ctx-actions">
            <Button variant="default" size="sm" type="button" disabled={busy} onClick={() => void save()}>{t('page.wc.notesSave')}</Button>
            <Button variant="ghost" size="sm" type="button" disabled={busy} onClick={() => updateDraft(() => null)}>{t('page.wc.notesCancel')}</Button>
          </div>
        </>
        : <div className="ctx-pinned-read">
          <div className="ctx-pinned-copy">
            <p className="ctx-pinned-title">{t('page.brief.pinnedNotes')}</p>
            {notes ? <BodyText text={notes} className="ctx-body" /> : <p className="ctx-muted">{t('page.wc.notesEmpty')}</p>}
          </div>
          <Button variant="ghost" size="sm" type="button" aria-label={notes ? t('page.wc.notesEditLabel') : t('page.wc.notesAddLabel')} disabled={!query.data} onClick={() => updateDraft(() => ({ notes, revision: query.data.revision }))}>{notes ? t('page.wc.notesEdit') : t('page.wc.notesAdd')}</Button>
        </div>}
    </div>
  </div>;
}

function OrganizationDialog({ topicId, open, onOpenChange }: { topicId: string | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation('knowledge');
  const query = useQuery({ queryKey: ['organizations', topicId], queryFn: () => api<any[]>(`/api/v1/knowledge/organizations?topicId=${topicId ?? 'inbox'}`), enabled: open });
  const [purpose, setPurpose] = useState(() => t('organization.defaultPurpose'));
  const [provider, setProvider] = useState('external');
  const { run, busy } = usePlatformAction();
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="flex max-h-[calc(100dvh-48px)] w-[min(640px,calc(100vw-32px))] max-w-none flex-col overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{t('page.organize.summary')}</DialogTitle>
        <DialogDescription>{t('page.wc.organizeDescription')}</DialogDescription>
      </DialogHeader>
      <div className="work-context work-context-embed ctx-stack">
        <Textarea aria-label={t('page.organize.goal')} className="ctx-field" value={purpose} onChange={(event) => setPurpose(event.target.value)} />
        <NativeSelect aria-label={t('page.organize.method')} className="ctx-select" value={provider} onChange={(event) => setProvider(event.target.value)}><option value="external">{t('page.organize.external')}</option><option value="builtin">{t('page.organize.builtin')}</option></NativeSelect>
        <div className="ctx-actions"><Button variant="default" className="ctx-btn ctx-btn-primary" disabled={busy || !purpose.trim()} onClick={() => void run(async () => { const request = await api<any>('/api/v1/knowledge/organizations', { method: 'POST', body: json({ topicId, purpose, provider }) }); return provider === 'builtin' ? api(`/api/v1/knowledge/organizations/${request.id}/generate`, { method: 'POST', body: '{}' }) : request; }, provider === 'builtin' ? t('page.organize.generated') : t('page.organize.prepared'))}>{t('page.organize.prepare')}</Button></div>
        {query.data?.map((request) => <article className="space-y-2 border-t pt-3" key={request.id}><p className="ctx-body">{request.purpose}</p><p className="ctx-muted">{request.status} · {new Date(request.createdAt).toLocaleString(intlLocale())}</p>{request.error && <p role="alert" className="ctx-error">{request.error}</p>}{request.result?.summary && <BodyText text={request.result.summary} className="ctx-body" />}{request.provider === 'external' && !['proposed', 'completed'].includes(request.status) && <OrganizationPrompt id={request.id} purpose={request.purpose} />}{request.proposalIds?.length > 0 && <a className="ctx-body underline" href="#/proposals">{t('page.organize.reviewProposals')}</a>}</article>)}
      </div>
    </DialogContent>
  </Dialog>;
}
