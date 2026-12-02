import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Archive, ChevronDown, CircleAlert, Ellipsis, GitBranch, List as ListIcon, FolderOpen, LoaderCircle, PanelLeft, PanelRight, ChevronRight, Pin, WifiOff } from 'lucide-react';
import { ApiError, api } from '@/lib/api.js';
import { json } from '@/lib/platform.js';
import { readHarnessDraft, writeHarnessDraft } from '@/lib/harness-image-drafts.js';
import { intlLocale } from '@/i18n/index.js';
import { compactTokens, windowPercent } from '@/lib/context-usage.js';
import { ChatComposer } from '@/components/chat/ChatComposer.js';
import { MobileNavigationDrawer, type MobileContextDrawer } from '@/components/layout/MobileNavigationDrawer.js';
import { ConversationShell } from '@/components/chat/ConversationShell.js';
import { ConversationScroller, type ConversationScrollerHandle } from '@/components/chat/ConversationScroller.js';
import { ComposerAttachments, ComposerToolsButton, ContextUsageButton, ConversationSheet } from '@/components/chat/ConversationParts.js';
import { Button } from '@/components/ui/button.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { PanelHeader } from '@/components/ui/panel-header.js';
import { Surface } from '@/components/ui/surface.js';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog.js';
import { FilterMenu, useFilterPanel } from '@/components/ui/filter-menu.js';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu.js';
import { Input } from '@/components/ui/input.js';
import { HarnessStartDialog } from './HarnessStartDialog.js';
import { HarnessSettings } from './HarnessSettings.js';
import { needsOpenCodeRefresh } from './openCodeSettingsState.js';
import { OpenCodeSessionSettings } from './OpenCodeSessionSettings.js';
import { HarnessApprovalRequest, HarnessContextDetails, HarnessPlan, HarnessQueueControls, HarnessTurnControls, type HarnessAction } from './HarnessRunControls.js';
import { HarnessWorkspaceTools, type HarnessAttachmentNotice, type HarnessWorkspaceToolsHandle } from './HarnessWorkspaceTools.js';
import { HarnessTimeline, HarnessUserMessage } from './HarnessTimeline.js';
import { HarnessSessionMenu, harnessSessionStatus, useRecentHarnessSessions } from './HarnessSessionMenu.js';
import { formatActivityTime, HARNESS_SPLIT_MIN_WIDTH, holdOrder, needsApproval } from './harness-session-list.js';
import { HarnessStatusPill, type HarnessStatusTone } from './HarnessThreadChrome.js';
import { rememberHarnessSession } from '@/lib/harness-navigation.js';
import { useHashRoute } from '@/hooks/useHashRoute.js';
import { HarnessProjectPicker, type HarnessProject, type ProjectComputer } from './HarnessProjectPicker.js';
import type { DirectoryPage } from '../../../../server/src/node-agent/directory-protocol.js';
import { applyHarnessEvent, HARNESS_ATTACHMENT_LIMIT, HARNESS_LEGACY_IMAGE_LIMIT, HARNESS_TEXT_LIMIT, imageAttachmentBytes, harnessKind, harnessNames, type HarnessKind, type HarnessCatalogPage, type HarnessHistoryPage, type HarnessOrganization,
  type HarnessCommand, type HarnessEvent, type HarnessInputAttachment, type HarnessSnapshot, type HarnessView } from '../../../../server/src/node-agent/harness-protocol.js';
import '@/components/chat/conversation.css';
import './harness-sessions.css';

const base = '/api/v1/harness-sessions';
const codex = { id: 'codex', name: 'Codex' };
const createKey = 'dovun-harness-create';
const emptyTimeline: HarnessView = { messages: [], turn: null, approvals: [], error: null };
type Harness = typeof codex;
type Session = {
  id: string; nodeId: string; nodeName: string | null; online: boolean; projectName: string;
  threadId: string | null; epoch: number; status: string; error: string | null; startCommandId: string;
  harness?: string; locationId: string; title?: string | null; activity?: 'approval' | 'running' | null; updatedAt: string;
  native?: boolean; historyAvailable?: boolean; settingsAvailable?: boolean; workspaceAvailable?: boolean; openCodeSettingsConfirmed?: boolean; dshSettingsConfirmed?: boolean;
  messageOriginAvailable?: boolean; attachmentImageLimit?: number;
  pinned?: boolean; archived?: boolean; unread?: boolean;
  pinOrder?: number; organization?: HarnessOrganization;
  sourceSessionId?: string | null;
};
type SessionRow = Pick<Session, 'id' | 'nodeId' | 'nodeName' | 'online' | 'projectName' | 'status' | 'title' | 'activity' | 'updatedAt' | 'pinned' | 'archived' | 'unread' | 'organization' | 'pinOrder'> & {
  nativeThreadId?: string; projectKey: string; projectPath?: string; projectPinOrder?: number; harness?: string;
};
type Detail = Session & { snapshot: HarnessSnapshot | null; current: boolean };
type List = {
  harnesses?: Harness[];
  nodes: Array<ProjectComputer & { supportsHarness: boolean; harnessLibrary?: boolean; harnessWorkspace?: boolean; harnessOrganization?: boolean; harnesses?: HarnessKind[]; zcodeCreate?: boolean }>;
  directories?: HarnessProject[];
  projectPins?: Array<{ nodeId: string; cwd: string; order: number }>;
  sessions: Session[];
  nextCursor?: string | null;
};
type Project = { id: string; name: string; locations: Array<{ id: string; nodeId: string; path: string; status: string }> };
type Receipt = { commandId: string; status: string; error: string | null; settings?: boolean; resultSessionId?: string };
type MessageCommand = Extract<HarnessCommand, { operation: 'send' | 'steer' }>;
type Pending = { command: HarnessCommand; localMessage?: boolean };
type LocalMessage = { command: MessageCommand; status: string; error?: string | null };
type ReadingPosition = { top: number; pages: number; turnId?: string; offset?: number };
type StartCommand = { nodeId: string; locationId: string; commandId: string; harness?: string };

function isMessageCommand(command: HarnessCommand): command is MessageCommand {
  return command.operation === 'send' || command.operation === 'steer';
}

function firstVisibleTurn(scroll: HTMLElement) {
  const top = scroll.getBoundingClientRect().top;
  return Array.from(scroll.querySelectorAll<HTMLElement>('[data-harness-turn]')).find((item) => item.getBoundingClientRect().bottom > top);
}

function load<T>(key: string): T | null {
  try { return JSON.parse(sessionStorage.getItem(key) ?? 'null') as T; } catch { return null; }
}
function save(key: string, value: unknown) {
  try {
    if (value == null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(value));
  } catch { /* Keep the live draft when storage is unavailable. */ }
}
function message(error: unknown, fallback: string) { return error instanceof Error ? error.message : fallback; }
function delivering(receipt: Receipt) { return receipt.status === 'queued' || receipt.status === 'dispatched'; }

function useHarnessStream(id: string) {
  const snapshotKey = `dovun-harness-timeline:${id}`;
  const [{ snapshot, liveMessageId }, setOutput] = useState<{ snapshot: HarnessSnapshot | null; liveMessageId?: string }>(() => ({
    snapshot: load<HarnessSnapshot>(snapshotKey),
  }));
  const [ready, setReady] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [unavailable, setUnavailable] = useState<string | null>(null);
  const current = useRef(snapshot);
  useEffect(() => {
    let source: EventSource | null = null;
    let receivedSnapshot = false;
    function connect(reset = false) {
      source?.close();
      setReady(false);
      let live = false;
      const view = current.current;
      // Cached snapshots from builds that did not request settings need a full refresh.
      const after = !reset && view && (receivedSnapshot || view.view.settings) ? `&after=${view.epoch}:${view.seq}` : '';
      const connection = source = new EventSource(`${base}/${encodeURIComponent(id)}/events?timeline=1&settings=1&workspace=1&permissions=1&advancedPermissions=1&modelSelection=1${after}`);
      connection.onerror = () => { if (source === connection) { live = false; setReady(false); } };
      connection.onmessage = (event) => {
        if (source !== connection) return;
        let data: HarnessSnapshot | { type: 'event'; epoch: number; seq: number; event: HarnessEvent } | { type: 'receipt'; receipt: Receipt } | { type: 'unavailable'; epoch: number; error: string } | { type: 'caughtUp'; epoch: number; seq: number };
        try { data = JSON.parse(event.data); } catch { connect(true); return; }
        const previous = current.current;
        if (data.type === 'receipt') { setReceipt(data.receipt); return; }
        if (data.type === 'unavailable') {
          if (!previous || data.epoch >= previous.epoch) { live = false; setUnavailable(data.error); setReady(false); }
          return;
        }
        if (data.type === 'caughtUp') {
          if (previous?.epoch === data.epoch && previous.seq === data.seq) { live = true; setReady(true); }
          return;
        }
        if (data.type === 'snapshot') {
          if (previous && (data.epoch < previous.epoch || data.epoch === previous.epoch && data.seq < previous.seq)) return;
          receivedSnapshot = true;
          current.current = data;
          setOutput({ snapshot: data });
          live = true;
          setUnavailable(null);
          setReady(true);
          return;
        }
        if (previous && (data.epoch < previous.epoch || data.epoch === previous.epoch && data.seq <= previous.seq)) return;
        if (!previous || previous.epoch !== data.epoch || data.seq !== previous.seq + 1) { connect(true); return; }
        const next = { ...previous, seq: data.seq, view: applyHarnessEvent(previous.view, data.event) };
        current.current = next;
        setOutput({ snapshot: next, liveMessageId: live && data.event.kind === 'delta' ? data.event.id : undefined });
      };
    }
    const remember = () => save(snapshotKey, current.current);
    const resume = () => { if (document.visibilityState === 'visible') connect(); else remember(); };
    const offline = () => setReady(false);
    connect();
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pagehide', remember);
    window.addEventListener('online', resume);
    window.addEventListener('offline', offline);
    return () => {
      remember();
      source?.close();
      source = null;
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pagehide', remember);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', offline);
    };
  }, [id, snapshotKey]);
  return { snapshot, liveMessageId, ready, receipt, unavailable };
}

type SessionMetadata = { title?: string; pinned?: boolean; archived?: boolean; read?: boolean };

function compareOrder(left?: number, right?: number) {
  if (left === right) return 0;
  return left === undefined ? 1 : right === undefined ? -1 : left - right;
}
function comparePinned(left: SessionRow, right: SessionRow) {
  return Number(!!right.pinned) - Number(!!left.pinned) || compareOrder(left.pinOrder, right.pinOrder);
}
function organizationGroup(session: SessionRow) {
  const { group, tag } = session.organization ?? {};
  if (group) return { key: JSON.stringify([session.nodeId, 'group', group.id]), name: group.name, order: group.order };
  if (tag) return { key: JSON.stringify([session.nodeId, 'tag', tag]), name: tag, order: undefined };
  return null;
}

function sectionDomId(key: string) {
  return 'harness-section-' + Array.from(key, (char) => char.charCodeAt(0).toString(36)).join('').slice(0, 64);
}

function SessionList({ sessions, groupBy, selectedId, opening, open, update, collapsed, toggleSection, hidden, now }: {
  sessions: SessionRow[]; groupBy: 'project' | 'organization' | null; selectedId?: string; opening?: string | null;
  open: (row: SessionRow) => void; update: (id: string, change: SessionMetadata) => void;
  collapsed: Record<string, boolean>; toggleSection: (key: string) => void; hidden: boolean; now: Date;
}) {
  const { t } = useTranslation('workspace');
  const [renaming, setRenaming] = useState<SessionRow | null>(null);
  const [title, setTitle] = useState('');
  // 指针悬停或焦点在列表上时冻结行序：内容照常更新，只是不换位置；离开后再按新顺序排列。
  const [pointerInside, setPointerInside] = useState(false);
  const [focusInside, setFocusInside] = useState(false);
  const frozen = !hidden && (pointerInside || focusInside);
  const shownOrder = useRef<Record<string, string[]>>({});
  useEffect(() => { if (hidden) { setPointerInside(false); setFocusInside(false); } }, [hidden]);
  const groups = new Map<string, SessionRow[]>();
  for (const session of sessions) {
    const key = groupBy === 'project' ? session.projectKey : groupBy === 'organization' ? organizationGroup(session)?.key ?? '' : '';
    const rows = groups.get(key) ?? [];
    rows.push(session);
    groups.set(key, rows);
  }
  const headings = new Map<string, number>();
  for (const [group, [session]] of groups) {
    if (!group || groupBy !== 'project') continue;
    const label = session.projectName + '\0' + session.nodeName;
    headings.set(label, (headings.get(label) ?? 0) + 1);
  }

  const sections = [...groups];
  if (groupBy === 'project') {
    sections.sort(([, [left]], [, [right]]) => compareOrder(left.projectPinOrder, right.projectPinOrder));
  }
  if (groupBy === 'organization') {
    sections.sort(([left, [first]], [right, [second]]) => Number(!!right) - Number(!!left) ||
      compareOrder(organizationGroup(first)?.order, organizationGroup(second)?.order));
    for (const [, entries] of sections) entries.sort((left, right) => comparePinned(left, right) ||
      compareOrder(left.organization?.group?.memberOrder, right.organization?.group?.memberOrder));
  }

  const ordered = sections.map(([group, entries]) => {
    const next = entries.map((row) => row.id);
    const previous = shownOrder.current[group];
    if (!frozen || !previous) return [group, entries] as const;
    const byId = new Map(entries.map((row) => [row.id, row]));
    return [group, holdOrder(previous, next).map((rowId) => byId.get(rowId)!)] as const;
  });
  useEffect(() => { shownOrder.current = Object.fromEntries(ordered.map(([group, entries]) => [group, entries.map((row) => row.id)])); });
  const locale = intlLocale();

  return <><div className="harness-session-rows" data-frozen={frozen || undefined}
    onPointerEnter={(event) => { if (event.pointerType !== 'touch') setPointerInside(true); }}
    onPointerMove={(event) => { if (event.pointerType !== 'touch' && !pointerInside) setPointerInside(true); }}
    onPointerLeave={() => setPointerInside(false)}
    onFocus={() => setFocusInside(true)}
    onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocusInside(false); }}>
    {ordered.map(([group, entries]) => {
      const heading = groupBy === 'organization' || groupBy === 'project';
      const isCollapsed = heading && Boolean(collapsed[group]);
      const bodyId = sectionDomId(group);
      return <section className="harness-session-group" key={group} data-section={group}>
      {heading && <h2 className="harness-section-title"><Button type="button" variant="plain" size="bare" className="harness-section-head"
        aria-expanded={!isCollapsed} aria-controls={bodyId} onClick={() => toggleSection(group)}>
        <ChevronDown className="harness-section-chevron size-3.5 shrink-0" aria-hidden="true" />
        {groupBy === 'project' && entries[0].projectPinOrder !== undefined && <Pin className="size-3.5 shrink-0 text-muted-foreground" role="img" aria-label={t('harness.pinnedProject')} />}
        <span className="min-w-0 truncate">{groupBy === 'organization' ? organizationGroup(entries[0])?.name ?? t('harness.ungrouped') : entries[0].projectName}</span>
        {(groupBy === 'project' || group) && <span className="min-w-0 truncate font-normal text-muted-foreground">{entries[0].nodeName}</span>}
        <span className="ml-auto shrink-0 font-normal text-muted-foreground tabular-nums">{entries.length}</span>
      </Button></h2>}
      {groupBy === 'project' && !isCollapsed && (headings.get(entries[0].projectName + '\0' + entries[0].nodeName) ?? 0) > 1 && entries[0].projectPath &&
        <p className="-mt-0.5 mb-1 pl-7 pr-2 text-xs text-muted-foreground [overflow-wrap:anywhere]">{entries[0].projectPath}</p>}
      <div id={bodyId} hidden={isCollapsed} className="harness-session-section-rows">
      {entries.map((session) => {
        const status = harnessSessionStatus(session, t);
        const nodeName = session.nodeName ?? t('harness.unknownComputer');
        const provider = harnessKind.safeParse(session.harness ?? codex.id).data;
        const harnessName = provider ? harnessNames[provider] : session.harness ?? codex.name;
        const meta = `${harnessName} · ${session.projectName} · ${nodeName}`;
        const rowTitle = session.title || session.projectName;
        const selected = selectedId === session.id;
        // 左侧固定宽度只放状态：待确认、运行中、离线；状态出现或消失不改变行高和列宽。
        const lead = opening === session.id ? <LoaderCircle className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />
          : !session.online ? <WifiOff className="size-4 text-muted-foreground" aria-hidden="true" />
            : session.status === 'ready' && session.activity === 'approval' ? <CircleAlert className="size-4 text-warning" aria-hidden="true" />
              : session.status === 'ready' && session.activity === 'running' ? <LoaderCircle className="size-4 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />
                : null;
        const time = formatActivityTime(session.updatedAt, now, locale);
        return <div key={session.id} className="harness-session-row" data-session-id={session.id} data-selected={selected || undefined}>
          <Button type="button" variant="row" size="bare" className="workspace-row harness-session-row-open" title={`${rowTitle}\n${meta}`}
          aria-current={selected ? 'page' : undefined} data-selected={selected || undefined}
          disabled={Boolean(session.nativeThreadId && (!session.online || opening))} aria-busy={opening === session.id || undefined}
          onClick={() => open(session)}>
          <span className="harness-session-row-lead">{lead}</span>
          <span className="harness-session-row-main">
            <span className="harness-session-row-line">
              {session.pinned && <Pin className="harness-session-row-pin size-3 shrink-0 self-center text-muted-foreground" role="img" aria-label={t('harness.pinned')} />}
              <span className="harness-session-row-title" data-unread={session.unread || undefined}>{rowTitle}</span>
              {time && <time className="harness-session-row-time" dateTime={session.updatedAt}>{time}</time>}
            </span>
            <span className="harness-session-row-line harness-session-row-sub">
              {status && <span className={'harness-session-row-status' + (status.tone === 'warning' ? ' text-warning' : '')}>{status.text}</span>}
              <span className="harness-session-row-meta">{meta}</span>
              <span className="harness-session-row-unread">{session.unread && <span className="block size-1.5 rounded-full bg-brand-link" role="img" aria-label={t('harness.unread')} />}</span>
            </span>
          </span>
          </Button>
          {!session.nativeThreadId && <DropdownMenu>
            <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" className="harness-session-row-more" aria-label={t('harness.sessionActionsFor', { title: rowTitle })}><Ellipsis /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => { setTitle(session.title || session.projectName); setRenaming(session); }}>{t('harness.rename')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => update(session.id, { pinned: !session.pinned })}>{t(session.pinned ? 'harness.unpin' : 'harness.pin')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => update(session.id, { archived: !session.archived })}>{t(session.archived ? 'harness.unarchive' : 'harness.archive')}</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => update(session.id, { read: Boolean(session.unread) })}>{t(session.unread ? 'harness.markRead' : 'harness.markUnread')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}
        </div>;
      })}
      </div>
    </section>;
    })}
  </div><Dialog open={!!renaming} onOpenChange={(next) => { if (!next) setRenaming(null); }}>
    <DialogContent>
      <DialogHeader><DialogTitle>{t('harness.rename')}</DialogTitle></DialogHeader>
      <form className="grid gap-4" onSubmit={(event) => {
        event.preventDefault();
        if (renaming && title.trim()) update(renaming.id, { title: title.trim() });
        setRenaming(null);
      }}>
        <Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={160} aria-label={t('harness.sessionTitle')} />
        <DialogFooter><Button type="submit" disabled={!title.trim()}>{t('settings:actions.save')}</Button></DialogFooter>
      </form>
    </DialogContent>
  </Dialog></>;
}

export function HarnessSessions({ id, harness, project: routeProject, navigation, mobileDrawer, open, selectHarness, selectProject }: {
  id?: string;
  harness?: string;
  project?: string;
  navigation: ReactNode;
  mobileDrawer?: MobileContextDrawer;
  open: (id?: string, scope?: { harness: string; project?: string }) => void;
  selectHarness: (id: string | null, fromChooser?: boolean) => void;
  selectProject: (id: string | null) => void;
}) {
  const { t } = useTranslation('workspace');
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<'project' | 'group' | 'recent' | 'archive'>('project');
  // 布局只看主区自身宽度：宽时列表和对话并排（列表可收起），窄时单列。
  const workspaceRef = useRef<HTMLElement>(null);
  const [split, setSplit] = useState(false);
  const [listCollapsed, setListCollapsed] = useState(false);
  const [approvalsOnly, setApprovalsOnly] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => new Date());
  const listScroll = useRef<HTMLDivElement>(null);
  const listScrollTop = useRef(0);
  const nativeRefreshAnchor = useRef<{ scroll: HTMLElement; id: string; offset: number } | null>(null);
  useLayoutEffect(() => {
    const element = workspaceRef.current;
    if (!element) return;
    const measure = () => setSplit(element.clientWidth >= HARNESS_SPLIT_MIN_WIDTH);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  const mobile = !!mobileDrawer && !split;
  const detail = useQuery({
    queryKey: ['harness-session', id], enabled: !!id,
    queryFn: () => api<Detail>(base + '/' + encodeURIComponent(id!) + '?timeline=1&settings=1&workspace=1&permissions=1&advancedPermissions=1&modelSelection=1'),
    refetchInterval: 4_000,
  });
  const actualHarness = detail.data ? detail.data.harness ?? codex.id : undefined;
  const panelOpen = !!(mobile && id && mobileDrawer?.visible);
  // undefined follows the current conversation, null is the chooser. Browsing
  // another provider is local to the drawer until the user opens a session.
  const [panelScope, setPanelScope] = useState<string | null>();
  useLayoutEffect(() => { if (!panelOpen) setPanelScope(undefined); }, [panelOpen]);
  useLayoutEffect(() => {
    if (mobileDrawer?.visible && !mobile) mobileDrawer.close();
  }, [mobile, mobileDrawer?.visible]);
  const choosePage = mobile && !id && !harness && !routeProject;
  const choosePanel = panelOpen && panelScope === null;
  const listHarness = (panelOpen && panelScope) || (mobile && id && actualHarness) || harness || codex.id;
  // The switcher spans projects. Dismissing it preserves the full-page list filter.
  const listProject = mobile && actualHarness && harness && actualHarness !== harness ? undefined : routeProject;
  const project = panelOpen ? undefined : listProject;
  const archived = mode === 'archive';
  const recent = mode === 'recent';
  const list = useInfiniteQuery({
    queryKey: ['harness-sessions', listHarness, project ?? null, archived, recent],
    enabled: !mobile || !id || !!actualHarness,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ harness: listHarness });
      if (project) params.set('locationId', project);
      if (archived) params.set('archived', '1');
      if (recent) params.set('order', 'recent');
      if (pageParam) params.set('cursor', pageParam);
      return api<List>(base + '?' + params, { signal });
    },
    getNextPageParam: (page) => page.nextCursor,
    refetchInterval: (query) => (query.state.data?.pages.length ?? 0) < 2 ? 5_000 : false,
  });
  const listData = list.data?.pages[0];
  const allSessions = list.data?.pages.flatMap((page) => page.sessions) ?? [];
  const harnesses = listData?.harnesses?.length ? listData.harnesses : [codex];
  const selected = harnesses.find(item => item.id === listHarness) ?? { id: listHarness, name: harnessNames[listHarness as HarnessKind] ?? listHarness };
  const sessions = allSessions.filter((session) => (session.harness ?? codex.id) === selected.id);
  const current = allSessions.find((session) => session.id === id);
  const [createOpen, setCreateOpen] = useState(false);
  const listProjectPanel = useFilterPanel();
  const [picker, setPicker] = useState<'new' | 'chat' | null>(null);
  const projects = useQuery({ queryKey: ['harness-projects'], queryFn: () => api<Project[]>('/api/projects') });
  const [locationId, setLocationId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [nativeError, setNativeError] = useState<{ project: string; text: string } | null>(null);
  const startGate = useRef(false);
  const openGate = useRef(false);
  const nodes = new Map(listData?.nodes.map((node) => [node.id, node]));
  const busyNodes = new Set(allSessions.filter((session) => session.status !== 'failed').map((session) => session.nodeId));
  const supportsSelected = (node?: List['nodes'][number]) => node?.harnesses
    ? node.harnesses.some((harness) => harness === selected.id) : node?.supportsHarness && selected.id === codex.id;
  const supportsCreate = (node?: List['nodes'][number]) => supportsSelected(node) && (selected.id !== 'zcode' || node?.zcodeCreate);
  const canCreate = selected.id !== 'zcode' || listData?.nodes.some((node) => supportsCreate(node));
  const discoverNodes = (listData?.nodes ?? []).filter((node) => node.online && node.harnessWorkspace && supportsSelected(node) &&
    (!archived || node.harnessOrganization && selected.id !== 'claude')).map((node) => node.id).sort();
  const organizationAvailable = sessions.some((session) => session.organization?.group || session.organization?.tag) ||
    (listData?.nodes ?? []).some((node) => node.harnessOrganization && supportsSelected(node));
  const activeView = mode === 'group' && !organizationAvailable ? 'project' : mode;
  const views = organizationAvailable ? (['project', 'group', 'recent', 'archive'] as const) : (['project', 'recent', 'archive'] as const);
  const discoveryKey = ['harness-index', selected.id, discoverNodes, archived];
  async function discoverPage(cursors: Record<string, string> | null, signal: AbortSignal) {
    const pending = cursors ? Object.entries(cursors) : discoverNodes.map((nodeId) => [nodeId, null] as const);
    const results = await Promise.allSettled(pending.map(async ([nodeId, cursor]) => {
      const page = await api<{ nextCursor: string | null }>(base + '/native/index', { method: 'POST', signal, body: json({ nodeId, cursor,
        ...(selected.id === codex.id ? {} : { harness: selected.id }),
        ...(archived ? { archived: true } : {}),
      }) });
      return [nodeId, page.nextCursor === cursor ? null : page.nextCursor] as const;
    }));
    const errors = results.flatMap((result) => result.status === 'rejected' ? [message(result.reason, t('harness.requestFailed'))] : []);
    const next = Object.fromEntries(results.flatMap((result) => result.status === 'fulfilled' && result.value[1] ? [[result.value[0], result.value[1]]] : [])) as Record<string, string>;
    return { next, errors };
  }
  // Index reads upsert native rows on the server. Refresh the first page and its priority rows
  // independently of the pagination cursor already in use.
  const discoveryHead = useQuery({
    queryKey: [...discoveryKey, 'first'], enabled: !choosePage && !choosePanel && discoverNodes.length > 0,
    staleTime: 30_000, retry: false, queryFn: ({ signal }) => discoverPage(null, signal),
    refetchInterval: organizationAvailable ? 30_000 : false,
  });
  const discovery = useInfiniteQuery({
    queryKey: [...discoveryKey, 'more'], enabled: false, retry: false,
    initialPageParam: discoveryHead.data?.next ?? null,
    queryFn: ({ pageParam, signal }) => discoverPage(pageParam, signal),
    getNextPageParam: (page) => Object.keys(page.next).length ? page.next : null,
  });
  const moreDiscovery = discovery.data ? discovery.hasNextPage : Boolean(Object.keys(discoveryHead.data?.next ?? {}).length);
  const discoveryError = Boolean(discoveryHead.data?.errors.length || discovery.data?.pages.some((page) => page.errors.length));
  useEffect(() => {
    if (!discoveryHead.dataUpdatedAt && !discovery.dataUpdatedAt) return;
    const scroll = listScroll.current;
    if (scroll?.scrollTop) {
      const top = scroll.getBoundingClientRect().top;
      const row = Array.from(scroll.querySelectorAll<HTMLElement>('[data-session-id]'))
        .find((item) => item.getBoundingClientRect().bottom > top);
      if (row?.dataset.sessionId) nativeRefreshAnchor.current = {
        scroll, id: row.dataset.sessionId, offset: row.getBoundingClientRect().top - top,
      };
    }
    void queryClient.invalidateQueries({ queryKey: ['harness-sessions'] });
  }, [discoveryHead.dataUpdatedAt, discovery.dataUpdatedAt, queryClient]);
  useLayoutEffect(() => {
    const anchor = nativeRefreshAnchor.current, scroll = listScroll.current;
    nativeRefreshAnchor.current = null;
    if (!anchor || scroll !== anchor.scroll) return;
    const row = scroll.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(anchor.id)}"]`);
    if (row?.getClientRects().length) scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - anchor.offset;
  }, [list.dataUpdatedAt, listHarness, project, archived, recent]);
  const registered = projects.data?.flatMap((project) => project.locations.flatMap((location) => {
    const node = nodes.get(location.nodeId);
    return location.status === 'verified' && node
      ? [{ ...location, projectName: project.name, computerName: node.name }] : [];
  })) ?? [];
  const directories = listData?.directories ?? [];
  const pathKey = (nodeId: string, path: string) => nodeId + '\0' + path;
  const projectPins = new Map(listData?.projectPins?.map((pin) => [pathKey(pin.nodeId, pin.cwd), pin.order]));
  const allLocations: HarnessProject[] = [...registered, ...directories];
  const registeredPaths = new Set(registered.map((item) => pathKey(item.nodeId, item.path)));
  const catalog = [...registered, ...directories.filter((dir) => !registeredPaths.has(pathKey(dir.nodeId, dir.path)))]
    .map((item) => ({ ...item, pinOrder: projectPins.get(pathKey(item.nodeId, item.path)) }))
    .sort((left, right) => compareOrder(left.pinOrder, right.pinOrder));
  const chosenLocation = allLocations.find((item) => item.id === project);
  const selectedProject = chosenLocation && (catalog.find((item) => item.id === project)
    ?? catalog.find((item) => item.nodeId === chosenLocation.nodeId && item.path === chosenLocation.path));
  const matchesProject = (locationId: string) => !project || locationId === project || Boolean(selectedProject &&
    allLocations.some((item) => item.id === locationId && item.nodeId === selectedProject.nodeId && item.path === selectedProject.path));
  const projectSummary = selectedProject?.projectName ?? project ?? '';
  const projectComputer = selectedProject && nodes.get(selectedProject.nodeId);
  const visibleSessions = sessions.filter((session) => matchesProject(session.locationId));
  const verifiedLocations = catalog.filter((item) => {
    const node = nodes.get(item.nodeId);
    return node?.online && supportsCreate(node) && (!project || item.id === selectedProject?.id);
  });
  const locations = verifiedLocations.filter((location) => nodes.get(location.nodeId)?.harnessLibrary || !busyNodes.has(location.nodeId));
  const choice = locations.find((location) => location.id === locationId);
  const verifiedNodes = new Set(verifiedLocations.map((location) => location.nodeId));
  const occupied = sessions.filter((session) => session.status !== 'failed' && verifiedNodes.has(session.nodeId) && !nodes.get(session.nodeId)?.harnessLibrary)
    .map((session) => ({ id: session.id, title: session.title || session.projectName, computerName: (session.title ? session.projectName + ' · ' : '') + (session.nodeName ?? t('harness.unknownComputer')) }));
  const nativeEnabled = Boolean(!archived && !recent && selected.id === codex.id && selectedProject && projectComputer?.online && projectComputer.harnessLibrary && !projectComputer.harnessWorkspace);
  const native = useInfiniteQuery({
    queryKey: ['harness-native', selectedProject?.nodeId, selectedProject?.id], enabled: nativeEnabled,
    initialPageParam: null as string | null, staleTime: 20_000, retry: false,
    queryFn: ({ pageParam, signal }) => api<HarnessCatalogPage>(base + '/native', { method: 'POST', signal,
      body: json({ nodeId: selectedProject!.nodeId, locationId: selectedProject!.id, cursor: pageParam }) }),
    getNextPageParam: (page, _pages, cursor) => page.nextCursor === cursor ? null : page.nextCursor,
  });
  const seen = new Set(sessions.filter((session) => session.nodeId === selectedProject?.nodeId && session.status !== 'failed').map((session) => session.threadId));
  const projectPaths = new Map(allLocations.map((location) => [location.id, location.path]));
  const projectKey = (id: string, nodeId: string) => pathKey(nodeId, projectPaths.get(id) ?? id);
  const rows: SessionRow[] = visibleSessions.map((session) => {
    const key = projectKey(session.locationId, session.nodeId);
    return { ...session, projectPath: projectPaths.get(session.locationId), projectKey: key, projectPinOrder: projectPins.get(key) };
  });
  if (!recent && selectedProject && selected.id === codex.id) {
    for (const page of native.data?.pages ?? []) for (const thread of page.threads) {
      if (seen.has(thread.threadId)) continue;
      seen.add(thread.threadId);
      rows.push({ id: 'native:' + thread.threadId, nativeThreadId: thread.threadId, nodeId: selectedProject.nodeId, nodeName: selectedProject.computerName,
        online: nativeEnabled, projectName: selectedProject.projectName, title: thread.title, status: 'ready', updatedAt: thread.updatedAt,
        projectKey: projectKey(selectedProject.id, selectedProject.nodeId), projectPath: selectedProject.path, organization: thread.organization,
        pinned: thread.organization?.pinned, pinOrder: thread.organization?.pinOrder ?? undefined });
    }
  }
  const indexed = new Map(rows.map((row) => [row.id, row]));
  const uniqueRows = [...indexed.values()];
  // 「最近更新」直接用后端按活动时间倒序返回的顺序，置顶只做行标记；其他视图保留原生优先级（置顶在前）。
  if (!recent) uniqueRows.sort((a, b) => comparePinned(a, b) || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  // 「待确认」只筛选已加载的行，不另发请求。
  const approvalRows = uniqueRows.filter(needsApproval);
  const shownRows = approvalsOnly && !panelOpen ? approvalRows : uniqueRows;
  const [metadataError, setMetadataError] = useState<string | null>(null);
  async function updateMetadata(sessionId: string, change: SessionMetadata) {
    setMetadataError(null);
    try {
      await api(`${base}/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: json(change) });
      void list.refetch();
      void queryClient.invalidateQueries({ queryKey: ['harness-session', sessionId] });
    } catch (failure) {
      setMetadataError(message(failure, t('harness.requestFailed')));
    }
  }

  function openListRow(sessionId: string) {
    if (panelOpen) mobileDrawer?.close();
    const nextProject = panelOpen && selected.id === actualHarness && sessions.find(row => row.id === sessionId)?.locationId === routeProject
      ? routeProject : project;
    open(sessionId, mobile ? { harness: selected.id, project: nextProject } : undefined);
  }
  async function openRow(row: SessionRow) {
    if (!row.nativeThreadId) {
      openListRow(row.id);
      if (row.unread) void updateMetadata(row.id, { read: true });
      return;
    }
    if (!nativeEnabled || !selectedProject || openGate.current) return;
    openGate.current = true;
    setOpening(row.id);
    setNativeError(null);
    const origin = window.location.hash;
    try {
      const result = await api<{ sessionId: string }>(base + '/native/open', { method: 'POST',
        body: json({ nodeId: selectedProject.nodeId, locationId: selectedProject.id, threadId: row.nativeThreadId }) });
      void list.refetch();
      if (window.location.hash === origin) openListRow(result.sessionId);
    } catch (failure) { setNativeError({ project: selectedProject.id, text: message(failure, t('harness.requestFailed')) }); }
    finally { openGate.current = false; setOpening(null); }
  }

  function changeCreateOpen(next: boolean) {
    if (startGate.current) return;
    if (next) {
      const previous = load<StartCommand>(createKey);
      const recovered = previous && visibleSessions.find((session) => session.startCommandId === previous.commandId);
      if (recovered) {
        save(createKey, null);
        open(recovered.id);
        return;
      }
      setLocationId(selectedProject?.id ?? previous?.locationId ?? '');
      setError(null);
    }
    setCreateOpen(next);
  }

  async function start() {
    if (!choice || startGate.current) return;
    startGate.current = true;
    setStarting(true);
    setError(null);
    const origin = window.location.hash;
    const saved = load<StartCommand>(createKey);
    const command = saved?.locationId === choice.id && saved.nodeId === choice.nodeId && (saved.harness ?? codex.id) === selected.id ? saved
      : { nodeId: choice.nodeId, locationId: choice.id, commandId: crypto.randomUUID(), ...(selected.id === codex.id ? {} : { harness: selected.id }) };
    save(createKey, command);
    try {
      const created = await api<{ sessionId: string }>(base, { method: 'POST', body: json(command) });
      save(createKey, null);
      setCreateOpen(false);
      void list.refetch();
      if (window.location.hash === origin) open(created.sessionId);
    } catch (failure) {
      setError(message(failure, t('harness.requestFailed')));
      void list.refetch();
    } finally { startGate.current = false; setStarting(false); }
  }

  useEffect(() => {
    if (id && (!mobile || actualHarness)) rememberHarnessSession({ id, harness: actualHarness ?? current?.harness ?? harness, project: detail.data?.locationId ?? current?.locationId ?? routeProject });
  }, [id, mobile, actualHarness, detail.data?.locationId, current?.harness, current?.locationId, harness, routeProject]);
  const locationError = error ?? projects.error?.message ?? list.error?.message;
  const chatHarness = harnesses.find(item => item.id === (actualHarness ?? current?.harness ?? harness)) ?? codex;
  // 宽窗：列表常驻（可收起）；窄窗：打开会话后对话占满，← 返回列表。列表页和抽屉共用同一份筛选、视图、组展开与选中状态。
  const showList = split ? !listCollapsed : panelOpen ? !choosePanel : !id && !choosePage;
  // 窄窗 ← 返回会清掉地址里的 sessionId；列表仍高亮刚才打开的那一行。
  const [lastOpened, setLastOpened] = useState(id);
  useEffect(() => { if (id) setLastOpened(id); }, [id]);
  const highlightedId = id ?? (split ? undefined : lastOpened);
  useLayoutEffect(() => {
    const scroll = listScroll.current;
    if (!showList || !scroll) return;
    scroll.scrollTop = panelOpen ? 0 : listScrollTop.current;
    const row = highlightedId ? scroll.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(highlightedId)}"]`) : null;
    if (row) {
      const box = scroll.getBoundingClientRect(), item = row.getBoundingClientRect();
      if (item.top < box.top || item.bottom > box.bottom) row.scrollIntoView({ block: 'nearest' });
    }
  }, [showList, panelOpen, listHarness]); // eslint-disable-line react-hooks/exhaustive-deps
  const expandList = () => setListCollapsed(false);
  // 「前往会话列表」：宽窗展开并排的列表，保留打开的会话；窄窗回到列表。
  const backToList = () => open(undefined, mobile ? { harness: actualHarness ?? harness ?? codex.id, project: listProject } : undefined);
  const showListFromChat = () => {
    if (!split) { backToList(); return; }
    expandList();
    // 列表已在旁边时，把焦点移到当前会话那一行（没有就第一行），让这一项仍有可见效果。
    requestAnimationFrame(() => {
      const scroll = listScroll.current;
      const row = (id && scroll?.querySelector<HTMLElement>(`[data-session-id="${CSS.escape(id)}"] .harness-session-row-open`))
        || scroll?.querySelector<HTMLElement>('.harness-session-row-open');
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'nearest' });
    });
  };
  const groupBy = activeView === 'group' ? 'organization' : activeView !== 'recent' && !selectedProject ? 'project' : null;
  const chooseProvider = (providerId: string) => {
    if (panelOpen) setPanelScope(providerId);
    else { setApprovalsOnly(false); selectHarness(providerId, true); }
  };
  const chooser = <section className="harness-list-pane min-h-0">
    <PanelHeader className="harness-list-header px-3" nav={panelOpen ? { close: { label: t('harness.closePanel'), onClick: mobileDrawer!.close } } : undefined}>
      <h1 className="truncate text-[15px] font-semibold">{t('harness.chooseHarness')}</h1>
    </PanelHeader>
    <div className="harness-list-scroll">
      {listData && <Surface tone="sheet" className="workspace-rows">{harnesses.map(item =>
        <Button key={item.id} variant="row" size="bare" className="workspace-row flex min-h-11 w-full items-center justify-between px-3"
          onClick={() => chooseProvider(item.id)}>{item.name}<ChevronRight className="size-4" aria-hidden="true" /></Button>)}</Surface>}
      {list.isLoading && <p role="status">{t('harness.loading')}</p>}
      {list.error && <div role="alert">{list.error.message} <Button variant="ghost" onClick={() => void list.refetch()}>{t('harness.retry')}</Button></div>}
    </div>
  </section>;
  const listNav = panelOpen ? {
    back: { label: t('harness.chooseHarness'), onClick: () => setPanelScope(null) },
    close: { label: t('harness.closePanel'), onClick: mobileDrawer!.close },
  } : mobile ? { back: { label: t('harness.chooseHarness'), onClick: () => selectHarness(null) } }
    : split ? { extra: <NavIconButton label={t('harness.collapseList')} icon={<PanelLeft />} onClick={() => setListCollapsed(true)} /> } : undefined;
  const listPane = <aside className="harness-list-pane min-h-0 min-w-0" hidden={!showList} aria-label={t('harness.sessionList')}>
        <div className="harness-list-top">
          {!mobile && navigation}
          <PanelHeader className="harness-list-header"
            nav={listNav}
            actions={!panelOpen && <>{canCreate && <HarnessStartDialog compactTrigger open={createOpen} onOpenChange={changeCreateOpen} harnessName={selected.name}
              locations={locations} value={choice?.id ?? ''} onSelect={setLocationId} onStart={start}
              unavailable={projectComputer && (!projectComputer.online ? t('harness.selectedOffline', { computer: projectComputer.name })
                : !supportsSelected(projectComputer) ? t('harness.selectedUnsupported', { computer: projectComputer.name, harness: selected.name }) : undefined)}
              onChooseProject={() => { setCreateOpen(false); setPicker('new'); }}
              occupied={occupied} onResume={(sessionId) => { setCreateOpen(false); open(sessionId); }}
              loading={list.isLoading || projects.isLoading} starting={starting} error={locationError} />}
            {project && <span className="min-w-0 max-w-[30vw] truncate text-xs text-muted-foreground">{projectSummary}</span>}
            <FilterMenu label={t('tasks:taskFilter.more')} activeLabel={t('tasks:taskFilter.moreFiltered', { summary: projectSummary })}
              count={project ? 1 : 0} clearLabel={t('tasks:taskFilter.clear')} onClear={() => { selectProject(null); setLocationId(''); }}
              triggerRef={listProjectPanel.triggerRef} onCloseAutoFocus={listProjectPanel.onMenuCloseFocus}>
              <DropdownMenuItem onSelect={listProjectPanel.requestOpen}><FolderOpen />{t('harness.chooseProject')}</DropdownMenuItem>
            </FilterMenu>
            </>}>
            <h1 className="truncate text-[15px] font-semibold">{mobile ? selected.name : t('harness.tab')}</h1>
          </PanelHeader>
          <div className="harness-list-toolbar" hidden={panelOpen}>
            {!mobile && <NativeSelect aria-label={t('harness.filter')} className="harness-list-select" value={selected.id}
              onChange={(event) => { setApprovalsOnly(false); selectHarness(event.target.value); }}>
              {harnesses.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </NativeSelect>}
            <HarnessProjectPicker open={listProjectPanel.open || picker !== null} returnFocusTo={listProjectPanel.open ? listProjectPanel.triggerRef.current : undefined} onOpenChange={(next) => {
              if (next) return;
              if (picker === 'new') setCreateOpen(true);
              listProjectPanel.setOpen(false);
              setPicker(null);
            }} projects={catalog} computers={listData?.nodes ?? []} value={picker === 'chat' ? current?.locationId : selectedProject?.id}
              loading={projects.isLoading || list.isLoading} error={projects.error?.message}
              browse={(nodeId, path) => api<DirectoryPage>(base + '/directories/browse', { method: 'POST', body: json({ nodeId, path }) })}
              selectDirectory={async (nodeId, path) => {
                const added = await api<HarnessProject>(base + '/directories/select', { method: 'POST', body: json({ nodeId, path }) });
                void queryClient.invalidateQueries({ queryKey: ['harness-index', selected.id] });
                return added;
              }}
              onChange={(item) => {
                if (item && !catalog.some((p) => p.id === item.id)) {
                  void list.refetch();
                  void projects.refetch();
                }
                if (picker !== 'chat' || !item || item.id !== current?.locationId) selectProject(item?.id ?? null);
                setLocationId(item?.id ?? '');
              }} />
            <div className="harness-list-views" role="group" aria-label={t('harness.listView')}>
              {views.map((view) => <Button key={view} type="button" size="sm" variant="tab" aria-pressed={activeView === view} onClick={() => {
                  setMode(view);
                  if (view === 'recent' && project) selectProject(null);
                }}>
                  {view === 'archive' && <Archive />}{t(view === 'group' && selected.id === 'claude' ? 'harness.view.tag' : 'harness.view.' + view)}
              </Button>)}
            </div>
          </div>
          {!panelOpen && (approvalRows.length > 0 || approvalsOnly) && <Button type="button" variant="row" size="bare" className="harness-list-attention"
            aria-pressed={approvalsOnly} data-testid="harness-approvals-filter" onClick={() => setApprovalsOnly(!approvalsOnly)}>
            <CircleAlert className="size-4 shrink-0 text-warning" aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{approvalsOnly ? t('harness.approvals.showAll') : t('harness.approvals.count', { count: approvalRows.length })}</span>
            <span className="text-xs text-muted-foreground tabular-nums">{approvalRows.length}</span>
          </Button>}
        </div>
        <div ref={listScroll} className="harness-list-scroll glass-scrollbar" data-testid="harness-list-scroll"
          onScroll={(event) => {
            nativeRefreshAnchor.current = null;
            if (!panelOpen) listScrollTop.current = event.currentTarget.scrollTop;
          }}>
          {list.error && <p role="alert" className="mb-3 px-2 text-sm text-destructive">{list.error.message}</p>}
          {metadataError && <p role="alert" className="mb-3 px-2 text-sm text-destructive">{metadataError}</p>}
          {nativeError && nativeError.project === selectedProject?.id && <p role="alert" className="mb-3 px-2 text-sm text-destructive">{nativeError.text}</p>}
          {shownRows.length > 0 && <SessionList sessions={shownRows} groupBy={groupBy} hidden={!showList} now={now}
            collapsed={collapsedSections} toggleSection={(key) => setCollapsedSections((value) => ({ ...value, [key]: !value[key] }))}
            selectedId={highlightedId} opening={opening} open={(row) => void openRow(row)} update={(sessionId, change) => void updateMetadata(sessionId, change)} />}
          {(list.isLoading || nativeEnabled && native.isPending || discoveryHead.isLoading) && <p role="status" className="px-2 py-4 text-sm text-muted-foreground">{t('harness.loading')}</p>}
          {nativeEnabled && native.error && <div className="flex flex-wrap items-center gap-2 px-2 py-3">
            <p role="alert" className="text-sm text-destructive">{native.error.message}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void native.refetch()}>{t('harness.retry')}</Button>
          </div>}
          {!list.isLoading && !list.error && !discoveryHead.isFetching && !discovery.isFetching && !rows.length && (!nativeEnabled || !native.isPending && !native.error && !native.hasNextPage) &&
            <p className="px-2 py-6 text-sm text-muted-foreground">{t(selectedProject ? 'harness.noProjectSessions' : 'harness.noSessions', { harness: selected.name, project: selectedProject?.projectName })}</p>}
          {list.hasNextPage && <Button type="button" variant="ghost" className="mt-2 min-h-11 w-full"
            disabled={list.isFetching} onClick={() => void list.fetchNextPage()}>{t(list.isFetchingNextPage ? 'harness.loading' : 'harness.moreSessions')}</Button>}
          {moreDiscovery && <Button type="button" variant="ghost" className="mt-2 min-h-11 w-full"
            disabled={discoveryHead.isFetching || discovery.isFetching} onClick={() => void discovery.fetchNextPage({ cancelRefetch: false })}>{t(discovery.isFetching ? 'harness.loading' : 'harness.moreNative')}</Button>}
          {discoveryError && <div className="flex items-center gap-2 px-2 py-3">
            <p role="status" className="text-sm text-muted-foreground">{t('harness.indexError')}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => {
              if (discoveryHead.data?.errors.length) void discoveryHead.refetch();
              if (discovery.data?.pages.some((page) => page.errors.length)) void discovery.refetch();
            }}>{t('harness.retry')}</Button>
          </div>}
          {nativeEnabled && native.hasNextPage && <Button type="button" variant="ghost" className="mt-2 min-h-11 w-full"
            disabled={native.isFetching} onClick={() => void native.fetchNextPage()}>{t(native.isFetchingNextPage ? 'harness.loading' : 'harness.moreSessions')}</Button>}
        </div>
      </aside>;
  return <section ref={workspaceRef} className="harness-workspace h-full min-h-0">
    <div className="harness-workspace-panes" data-session-open={Boolean(id)} data-layout={split ? 'split' : 'single'}
      data-list-collapsed={split && listCollapsed || undefined} data-testid="harness-workspace">
      {panelOpen && mobileDrawer ? <MobileNavigationDrawer
        title={choosePanel ? t('harness.chooseHarness') : panelScope && panelScope !== actualHarness ? selected.name : t('harness.contextSessions')}
        motion={mobileDrawer.motion}
        onCloseAutoFocus={event => {
          const trigger = workspaceRef.current?.querySelector<HTMLButtonElement>('[data-context-trigger]');
          if (trigger) { event.preventDefault(); trigger.focus({ preventScroll: true }); }
        }}>
        {choosePanel ? chooser : listPane}
      </MobileNavigationDrawer> : choosePage ? chooser : listPane}
      <div ref={mobile && id && actualHarness ? mobileDrawer!.region : undefined} className="harness-detail-pane min-h-0 min-w-0" hidden={!split && !id}>
        {id ? <HarnessDetail key={id} id={id} summary={current} harness={chatHarness} detail={detail} contextPanel={mobile ? mobileDrawer : undefined}
          back={backToList} showList={showListFromChat}
          layout={split ? listCollapsed ? 'collapsed' : 'split' : 'single'} expandList={expandList}
          chooseProject={() => setPicker('chat')} openSession={open} />
          : <div className="harness-detail-empty" data-testid="harness-detail-empty">
            {split && listCollapsed && <NavIconButton className="harness-detail-empty-expand" label={t('harness.expandList')} icon={<PanelLeft />} onClick={expandList} />}
            <span>{t('harness.chooseSession')}</span>
          </div>}
      </div>
    </div>
  </section>;
}

function HarnessDetail({ id, summary, harness, detail, contextPanel, back, showList, layout, expandList, chooseProject, openSession }: {
  detail: UseQueryResult<Detail>; contextPanel?: MobileContextDrawer;
  id: string; summary?: Session; harness: Harness; back: () => void; chooseProject: () => void; openSession: (id: string) => void;
  /** 回到列表：宽窗展开并排列表，窄窗返回列表页。 */
  showList: () => void;
  /** single：单列，左上 ← 返回；split：列表在旁边；collapsed：列表已收起，左上可展开。 */
  layout: 'single' | 'split' | 'collapsed'; expandList: () => void;
}) {
  const { t } = useTranslation(['workspace', 'chat']);
  const queryClient = useQueryClient();
  const path = `${base}/${encodeURIComponent(id)}`;
  const draftKey = `dovun-harness-draft:${id}`;
  const attachmentKey = `dovun-harness-attachments:${id}`;
  const pendingKey = `dovun-harness-pending:${id}`;
  const outgoingKey = `dovun-harness-outgoing:${id}`;
  const readingKey = `dovun-harness-reading:${id}`;
  const [draft, setDraft] = useState(() => load<string>(draftKey) ?? '');
  const [attachments, setAttachments] = useState<HarnessInputAttachment[]>([]);
  const [draftRestored, setDraftRestored] = useState(false);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [attachmentNotice, setAttachmentNotice] = useState<HarnessAttachmentNotice | null>(null);
  const [toolRequest, setToolRequest] = useState<'files' | 'commands' | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [outgoing, setOutgoing] = useState<LocalMessage[]>([]);
  const outgoingRef = useRef(outgoing);
  const pendingRef = useRef(pending);
  const [sending, setSending] = useState(false);
  const sendGate = useRef(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [openCodeRefresh, setOpenCodeRefresh] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [openCodeRefreshError, setOpenCodeRefreshError] = useState<string | null>(null);
  const entryRefreshEpoch = useRef<number | null>(null);
  const settingsPanelRefreshRequested = useRef(false);
  // 消息区用 AI 助手同一个 ConversationScroller：贴底跟随、不抢用户上滑、离开底部后给出「回到最新」。
  const scroller = useRef<ConversationScrollerHandle>(null);
  const historyAnchor = useRef<{ row: HTMLElement; top: number; pages: number } | null>(null);
  const [savedPosition] = useState(() => load<ReadingPosition>(readingKey));
  const restoringPosition = useRef(savedPosition);
  const readingPosition = useRef(savedPosition);
  const readingPages = useRef(0);
  const [scrolled, setScrolled] = useState(false);
  const [inputToolsOpen, setInputToolsOpen] = useState(false);
  const [usageOpen, setUsageOpen] = useState(false);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const workspaceTools = useRef<HarnessWorkspaceToolsHandle>(null);
  const recent = useRecentHarnessSessions(!contextPanel);
  const { openHarnessSessions } = useHashRoute();
  useEffect(() => {
    const closeDetails = () => { setInputToolsOpen(false); setUsageOpen(false); };
    window.addEventListener('hashchange', closeDetails);
    return () => window.removeEventListener('hashchange', closeDetails);
  }, []);

  const stream = useHarnessStream(id);
  const snapshot = stream.snapshot ?? detail.data?.snapshot;
  const view = snapshot?.view;
  const settings = detail.data?.settingsAvailable ? view?.settings : undefined;
  const provider = harnessKind.safeParse(detail.data?.harness ?? summary?.harness).data ?? harnessKind.safeParse(harness.id).data;
  const dsh = provider === 'dsh';
  const confirmedSettings = provider === 'opencode' || dsh;
  const supportsConfirmedSettings = dsh ? detail.data?.dshSettingsConfirmed : detail.data?.openCodeSettingsConfirmed;
  const historyEnabled = Boolean(detail.data?.historyAvailable && (detail.data.native || detail.data.title || view?.messages.length));
  const history = useInfiniteQuery({
    queryKey: ['harness-history', id, detail.data?.threadId, snapshot?.epoch], enabled: historyEnabled,
    initialPageParam: null as string | null, staleTime: 30_000, retry: false, refetchOnWindowFocus: false,
    queryFn: ({ pageParam, signal }) => api<HarnessHistoryPage>(path + '/history', { method: 'POST', signal, body: json({ cursor: pageParam }) }),
    getNextPageParam: (page, _pages, cursor) => page.nextCursor === cursor ? null : page.nextCursor,
  });
  const historicalViews = useMemo(() => (history.data?.pages ?? []).slice().reverse().map((page) => page.view), [history.data]);
  readingPages.current = historicalViews.length;
  const historyLoading = historyEnabled && history.isPending;
  const confirmedCommands = useMemo(() => new Set([...(view?.messages ?? []), ...historicalViews.flatMap((page) => page.messages)]
    .filter((message) => message.role === 'user').map((message) => message.clientCommandId ?? message.id)), [view?.messages, historicalViews]);
  const visibleOutgoing = outgoing.filter((message) => !confirmedCommands.has(message.command.commandId));
  if (pending?.localMessage && isMessageCommand(pending.command) && !confirmedCommands.has(pending.command.commandId)) {
    visibleOutgoing.push({ command: pending.command, status: receipt?.commandId === pending.command.commandId ? receipt.status : 'waitingForComputer' });
  }
  const hasMessages = Boolean(visibleOutgoing.length || view?.messages.length || view?.turn || historicalViews.some((page) => page.messages.length || page.tools?.length));
  const currentTurn = view?.turn;
  const inProgress = currentTurn?.status === 'inProgress';
  const awaitingApproval = Boolean(view?.approvals.length);
  const enabled = draftRestored && !!detail.data?.online && !!snapshot && stream.ready && !stream.unavailable && detail.data.status !== 'failed';
  const actionsDisabled = !enabled || !!pending || sending;
  const startCommandId = detail.data?.startCommandId;
  const waitingForStart = !snapshot && detail.data?.status === 'creating' && !detail.data.native;
  const commandId = pending?.command.commandId ?? (waitingForStart ? startCommandId : undefined);
  const tracked = useQuery({
    queryKey: ['harness-receipt', id, commandId], enabled: !!commandId,
    queryFn: () => api<Receipt>(`${path}/commands/${encodeURIComponent(commandId!)}`),
    refetchInterval: 2_000, retry: false,
  });

  useEffect(() => {
    let active = true;
    void Promise.allSettled([
      readHarnessDraft<HarnessInputAttachment[]>(attachmentKey),
      readHarnessDraft<Pending>(pendingKey),
      readHarnessDraft<LocalMessage[]>(outgoingKey),
    ]).then(([savedAttachments, savedPending, savedOutgoing]) => {
      if (!active) return;
      if (savedAttachments.status === 'fulfilled') setAttachments(savedAttachments.value ?? []);
      if (savedPending.status === 'fulfilled') {
        pendingRef.current = savedPending.value;
        setPending(savedPending.value);
      }
      if (savedOutgoing.status === 'fulfilled') {
        outgoingRef.current = savedOutgoing.value ?? [];
        setOutgoing(outgoingRef.current);
      }
      if ([savedAttachments, savedPending, savedOutgoing].some((saved) => saved.status === 'rejected')) {
        setAttachmentNotice({ error: true, text: t('harness.files.restoreFailed') });
      }
      setDraftRestored(true);
    });
    return () => { active = false; };
  }, [attachmentKey, pendingKey, outgoingKey, t]);

  const updateOutgoing = useCallback((messages: LocalMessage[]) => {
    outgoingRef.current = messages;
    writeHarnessDraft(outgoingKey, messages);
    setOutgoing(messages);
  }, [outgoingKey]);
  function rememberMessage(message: LocalMessage) {
    updateOutgoing([...outgoingRef.current.filter((item) => item.command.commandId !== message.command.commandId), message]);
  }
  useEffect(() => {
    const next = outgoingRef.current.filter((message) => !confirmedCommands.has(message.command.commandId));
    if (next.length !== outgoingRef.current.length) updateOutgoing(next);
  }, [confirmedCommands, outgoing, updateOutgoing]);

  function updateDraft(value: string) {
    setDraft(value);
    save(draftKey, value);
    if (detail.data?.workspaceAvailable && !actionsDisabled) {
      if (/(^|\s)@$/.test(value)) setToolRequest('files');
      if (value === '/') setToolRequest('commands');
    }
  }
  function editAttachments(change: (files: HarnessInputAttachment[]) => HarnessInputAttachment[]) {
    setAttachments((previous) => {
      const updated = change(previous);
      writeHarnessDraft(attachmentKey, updated.length ? updated : null);
      return updated;
    });
  }
  function updatePending(value: Pending | null) { pendingRef.current = value; setPending(value); writeHarnessDraft(pendingKey, value); }
  function observe(next: Receipt) {
    const active = pendingRef.current;
    const expected = active?.command.commandId ?? (waitingForStart ? startCommandId : undefined);
    if (next.commandId !== expected) return;
    const refreshingSettings = confirmedSettings && active?.command.operation === 'configure' && !Object.keys(active.command.changes).length;
    setReceipt((previous) => {
      if (previous?.commandId === next.commandId && delivering(next) && previous.status !== 'queued') return previous;
      return { ...next, settings: active?.command.operation === 'configure' && !refreshingSettings };
    });
    if (next.commandId === startCommandId && !delivering(next)) void detail.refetch();
    if (!active || delivering(next)) return;
    if (refreshingSettings) {
      setOpenCodeRefresh(next.status === 'accepted' ? 'ready' : 'failed');
      setOpenCodeRefreshError(next.status === 'accepted' ? null : next.error ?? t('harness.requestFailed'));
    } else if (active.command.operation === 'configure') {
      setSettingsError(next.status === 'accepted' ? null : next.error ?? t('harness.requestFailed'));
      if (next.status !== 'accepted') void detail.refetch();
    }
    if (active.localMessage && isMessageCommand(active.command)) {
      rememberMessage({ command: active.command, status: next.status, error: next.error });
    } else if (next.status === 'accepted' && (isMessageCommand(active.command) || active.command.operation === 'enqueue')) {
      const text = active.command.text;
      const sent = active.command.attachments;
      setDraft((value) => {
        if (value.trim() !== text) return value;
        save(draftKey, '');
        return '';
      });
      if (sent?.length) editAttachments((files) => JSON.stringify(files) === JSON.stringify(sent) ? [] : files);
    }
    updatePending(null);
  }
  useEffect(() => { if (stream.receipt) observe(stream.receipt); }, [stream.receipt]);
  useEffect(() => { if (tracked.data) observe(tracked.data); }, [tracked.data]);
  useEffect(() => {
    if (stream.ready) void queryClient.invalidateQueries({ queryKey: ['harness-sessions'] });
  }, [queryClient, stream.ready, inProgress, awaitingApproval]);

  useLayoutEffect(() => {
    const previous = restoringPosition.current, scroll = scroller.current?.element();
    if (!previous || !scroll || !hasMessages) return;
    const row = previous.turnId ? scroll.querySelector<HTMLElement>(`[data-harness-turn="${CSS.escape(previous.turnId)}"]`) : null;
    if (!row && detail.isPending) return;
    // A turn can span two history pages. Restore its loaded sections before measuring the anchor.
    if (historyEnabled && !history.isError && (historyLoading || history.hasNextPage && historicalViews.length < previous.pages)) {
      if (history.hasNextPage && !history.isFetching) void history.fetchNextPage({ cancelRefetch: false });
      return;
    }
    scroll.scrollTop = row ? scroll.scrollTop + row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - (previous.offset ?? 0)
      : previous.top;
    restoringPosition.current = null;
    scroller.current?.settle();
  }, [detail.isPending, hasMessages, historicalViews, history, historyEnabled, historyLoading, view]);
  useLayoutEffect(() => {
    const scroll = scroller.current?.element();
    const remember = () => {
      if (!restoringPosition.current && scroll?.isConnected && scroll.clientHeight > 0) {
        const awayFromEnd = scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 2;
        const row = awayFromEnd ? firstVisibleTurn(scroll) : undefined;
        readingPosition.current = awayFromEnd ? { top: scroll.scrollTop, pages: readingPages.current,
          ...(row ? { turnId: row.dataset.harnessTurn, offset: row.getBoundingClientRect().top - scroll.getBoundingClientRect().top } : {}) } : null;
      }
      save(readingKey, readingPosition.current);
    };
    window.addEventListener('pagehide', remember);
    return () => {
      window.removeEventListener('pagehide', remember);
      remember();
    };
  }, [readingKey]);
  useLayoutEffect(() => {
    const scroll = scroller.current?.element(), anchor = historyAnchor.current;
    if (!scroll || !anchor || (history.data?.pages.length ?? 0) <= anchor.pages) return;
    historyAnchor.current = null;
    if (anchor.row.isConnected) scroll.scrollTop += anchor.row.getBoundingClientRect().top - anchor.top;
    scroller.current?.settle();
  }, [history.data]);

  function jumpToLatest() {
    historyAnchor.current = null;
    restoringPosition.current = null;
    readingPosition.current = null;
    scroller.current?.jumpToLatest();
  }

  function loadOlder() {
    if (!history.hasNextPage || history.isFetching || !detail.data?.historyAvailable) return;
    const scroll = scroller.current?.element();
    if (scroll) {
      const row = firstVisibleTurn(scroll);
      if (row) historyAnchor.current = { row, top: row.getBoundingClientRect().top, pages: history.data?.pages.length ?? 0 };
      scroller.current?.settle();
    }
    void history.fetchNextPage({ cancelRefetch: false }).then((result) => { if (result.isError) historyAnchor.current = null; });
  }

  async function post(command: HarnessCommand) {
    if (sendGate.current) return;
    sendGate.current = true;
    setSending(true);
    setError(null);
    const refreshingSettings = confirmedSettings && command.operation === 'configure' && !Object.keys(command.changes).length;
    if (refreshingSettings) { setOpenCodeRefresh('loading'); setOpenCodeRefreshError(null); }
    else if (command.operation === 'configure') setSettingsError(null);
    try { observe(await api<Receipt>(`${path}/commands?advancedPermissions=1`, { method: 'POST', body: json(command) })); }
    catch (failure) {
      const reason = message(failure, t('harness.requestFailed'));
      setError(reason);
      if (refreshingSettings) { setOpenCodeRefresh('failed'); setOpenCodeRefreshError(reason); }
      else if (command.operation === 'configure') setSettingsError(reason);
      if (failure instanceof ApiError && failure.status && failure.status < 500) {
        if (pendingRef.current?.localMessage && isMessageCommand(command)) {
          rememberMessage({ command, status: 'rejected', error: reason });
        }
        updatePending(null);
      }
    } finally { sendGate.current = false; setSending(false); }
  }
  function act(action: HarnessAction) {
    if (!enabled || !snapshot || pendingRef.current || sendGate.current) return;
    if ('attachments' in action && action.attachments?.some((file) =>
      file.kind === 'imageFile' && imageAttachmentBytes(file.content) > (detail.data?.attachmentImageLimit ?? HARNESS_LEGACY_IMAGE_LIMIT))) {
      setAttachmentNotice({ error: true, text: t('harness.files.largeImageUpdate') });
      return;
    }
    if ('text' in action) jumpToLatest();
    const command = { ...action, commandId: crypto.randomUUID(), expectedEpoch: snapshot.epoch };
    const localMessage = Boolean(detail.data?.messageOriginAvailable && isMessageCommand(command));
    setReceipt(null);
    updatePending({ command, localMessage });
    if (localMessage) {
      updateDraft('');
      editAttachments(() => []);
    }
    void post(command);
  }

  function refreshConfirmedSettings() {
    settingsPanelRefreshRequested.current = true;
    if (!supportsConfirmedSettings || !enabled || !snapshot || !settings || pendingRef.current || sendGate.current || dsh && inProgress) return;
    settingsPanelRefreshRequested.current = false;
    entryRefreshEpoch.current = snapshot.epoch;
    act({ operation: 'configure', expectedSettingsRevision: settings.revision, changes: {}, nativeConfirmed: true });
  }
  useEffect(() => {
    if (confirmedSettings && supportsConfirmedSettings && enabled && settings && snapshot && needsOpenCodeRefresh(snapshot.epoch, entryRefreshEpoch.current, settingsPanelRefreshRequested.current)
        && !pending && !sending && (!dsh || !inProgress)) refreshConfirmedSettings();
  }, [confirmedSettings, supportsConfirmedSettings, enabled, settings, snapshot, pending, sending, dsh, inProgress]);

  function restoreOutgoing(command: MessageCommand) {
    if (draft.trim() || attachments.length) return;
    updateDraft(command.text);
    editAttachments(() => command.attachments ?? []);
    updateOutgoing(outgoingRef.current.filter((message) => message.command.commandId !== command.commandId));
  }

  const session = detail.data ?? summary;
  const name = provider ? harnessNames[provider] : harness.name;
  const zcode = provider === 'zcode';
  const queued = provider !== undefined && provider !== 'codex' && !zcode;
  const workspaceQueue = (detail.data ?? summary)?.workspaceAvailable === true && name === harnessNames.codex;
  // 运行中默认排到下一轮；只有不支持排队的 Harness 才追加到当前轮。
  const queueWhileRunning = queued || workspaceQueue;
  const sendLabel = inProgress && !zcode ? queueWhileRunning ? 'harness.queue.enqueue' : 'harness.steer' : 'harness.send';
  const projectName = session?.projectName;
  const nodeName = session?.nodeName ?? t('harness.unknownComputer');
  const status = !session ? 'reconnecting' : !session.online ? 'offline' : enabled ? 'ready'
    : stream.unavailable ? 'unavailable' : session.status === 'ready' ? 'reconnecting' : session.status;
  const detailError = detail.error?.message ?? stream.unavailable ?? detail.data?.error;
  const approvalControls = view?.approvals.map((request) => <HarnessApprovalRequest key={request.id} request={request}
    harnessName={name} provider={provider} disabled={actionsDisabled} act={act} />);
  const visibleReceipt = receipt && (waitingForStart || receipt.commandId !== startCommandId)
    && !visibleOutgoing.some(({ command }) => command.commandId === receipt.commandId) ? receipt : null;
  const workspace = session?.workspaceAvailable === true;
  const imageLimit = session?.attachmentImageLimit ?? HARNESS_LEGACY_IMAGE_LIMIT;
  const codexControls = workspace && name === harnessNames.codex;
  const showContextUsage = codexControls || workspace && (provider === 'kimi' || provider === 'dsh');
  const attachmentInput = workspace && attachments.length ? { attachments } : {};
  const currentPlan = workspace && view?.plan?.turnId === currentTurn?.id ? view?.plan : undefined;
  const planControls = currentPlan && <HarnessPlan plan={currentPlan}
    canApprove={!actionsDisabled && currentPlan.ready && currentTurn?.status === 'completed' && settings?.mode === 'plan' && Boolean(settings.model) && !view?.queue?.items.length}
    approve={() => {
      if (settings) act({ operation: 'approvePlan', turnId: currentPlan.turnId, expectedSettingsRevision: settings.revision });
    }} />;

  const statusPill: { tone: HarnessStatusTone; label: string } = status === 'offline' ? { tone: 'offline', label: t('harness.status.offline') }
    : status !== 'ready' ? { tone: 'muted', label: t('harness.status.' + status) }
      : awaitingApproval ? { tone: 'attention', label: t('harness.waitingApproval') }
        : inProgress ? { tone: 'running', label: t('harness.turn.inProgress') } : { tone: 'ready', label: t('harness.status.ready') };
  // 确认卡片留在会话流里；头部「待确认」滚到第一张卡片、聚焦它的第一个按钮并短暂描边。
  function jumpToApproval() {
    const card = scroller.current?.element()?.querySelector<HTMLElement>('[data-harness-approval]');
    if (!card) return;
    card.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    card.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true });
    card.dataset.highlight = '';
    window.setTimeout(() => { delete card.dataset.highlight; }, 1200);
  }
  const title = session?.title || projectName || t('harness.tab');
  const configurePlan = settings?.planAvailable && (provider !== 'codex' || settings.model)
    ? () => act({ operation: 'configure', expectedSettingsRevision: settings.revision, changes: { mode: 'plan' } }) : undefined;
  const compact = codexControls ? () => act({ operation: 'compact' }) : undefined;
  const capacity = Math.max(0, HARNESS_ATTACHMENT_LIMIT - attachments.length);
  // 用量环与 AI 助手同一个组件；数值只用 Harness 自己报告的用量，不在本地估算。
  const usage = view?.usage;
  const usageStats = usage ? { estimatedInputTokens: usage.used, contextWindow: usage.limit ?? null } : null;
  const usagePercent = usageStats ? windowPercent(usageStats) : null;
  const usageValue = !usageStats ? '—' : usagePercent === null ? t('chat:usage.tokenValue', { tokens: compactTokens(usageStats.estimatedInputTokens) })
    : t('chat:usage.percentValue', { percent: Math.round(usagePercent) });
  const toolRow = 'workspace-row flex min-h-11 w-full justify-start px-2';

  return <ConversationShell as="section" className="harness-thread overflow-hidden" presentation="direct" scrolled={scrolled} aria-label={t('harness.detail')}
    data-session-id={id}
    header={{
      nav: layout === 'single' ? { back: { onClick: back, label: t('harness.back'), className: 'harness-thread-back' },
        extra: contextPanel && <NavIconButton className="harness-thread-global" label={t('app:shell.mainNav')} icon={<PanelLeft />} onClick={contextPanel.openGlobal} /> }
        : layout === 'collapsed' ? { extra: <NavIconButton label={t('harness.expandList')} icon={<PanelLeft />} onClick={expandList} /> } : undefined,
      title: <>
        {contextPanel ? <Button type="button" variant="ghost" size="bare" className="harness-thread-title" data-context-trigger=""
          title={title} aria-label={t('harness.contextSessions')} aria-haspopup="dialog" aria-expanded={contextPanel.visible} disabled={!detail.data} onClick={contextPanel.open}>
          <h2 className="flex min-w-0 items-center gap-1"><span className="truncate">{title}</span><PanelRight className="size-4 shrink-0" aria-hidden="true" /></h2>
        </Button> : <HarnessSessionMenu sessions={recent.sessions} currentId={id} onOpenList={showList}
          onOpen={(sessionId) => openHarnessSessions(recent.sessions.find((item) => item.id === sessionId)?.target ?? { id: sessionId })}>
          <Button type="button" variant="ghost" size="bare" className="harness-thread-title" data-testid="harness-title-switcher" title={title}>
            <h2 className="flex min-w-0 items-center gap-1"><span className="truncate">{title}</span><ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /></h2>
          </Button>
        </HarnessSessionMenu>}
        <p className="truncate text-xs text-muted-foreground" title={nodeName}>{name}{session && (session.title ? ' · ' + projectName : '') + ' · ' + nodeName}</p>
      </>,
      // 头部最多三项：状态（待确认时可点，跳到会话流里的确认卡片）、权限·模型、更多。低频操作都在「更多」里。
      actions: <div className="harness-thread-pills">
        <HarnessStatusPill tone={statusPill.tone} label={statusPill.label} onClick={statusPill.tone === 'attention' ? jumpToApproval : undefined} />
        {confirmedSettings && detail.data?.settingsAvailable ? <OpenCodeSessionSettings settings={settings} online={enabled && !!supportsConfirmedSettings}
          supported={!!supportsConfirmedSettings}
          busy={!!pending || sending || dsh && !!inProgress} refreshing={openCodeRefresh} refreshError={openCodeRefreshError}
          saving={pending?.command.operation === 'configure' && Object.keys(pending.command.changes).length > 0}
          saved={receipt?.settings === true && receipt.status === 'accepted'} error={settingsError}
          onRefresh={refreshConfirmedSettings}
          onRetry={pending?.command.operation === 'configure' && !sending && (tracked.error || error) ? () => void post(pending.command) : undefined}
          onSave={(changes, revision) => act({ operation: 'configure', expectedSettingsRevision: revision,
            changes: dsh ? { model: changes.model, effort: changes.effort } : changes, nativeConfirmed: true })}
          dshPermission={dsh ? {
            disabled: actionsDisabled,
            change: (changes) => { if (settings) act({ operation: 'configure', expectedSettingsRevision: settings.revision, changes }); },
          } : undefined} />
          : settings && <HarnessSettings trigger="pill" settings={settings} harness={provider} disabled={actionsDisabled} saving={pending?.command.operation === 'configure'}
          error={settingsError} onChange={(changes) => act({ operation: 'configure', expectedSettingsRevision: settings.revision, changes })}
          onForkProvider={codexControls && !inProgress ? (modelProvider) => act({ operation: 'fork', modelProvider }) : undefined} />}
        <DropdownMenu>
          <DropdownMenuTrigger asChild><Button type="button" variant="ghost" size="icon-sm" data-testid="harness-more-actions" aria-label={t('harness.sessionActions')} title={t('harness.sessionActions')}><Ellipsis /></Button></DropdownMenuTrigger>
          <DropdownMenuContent data-assistant-floating align="end">
            <DropdownMenuItem onSelect={showList}><ListIcon />{t('harness.recent.listFallback')}</DropdownMenuItem>
            {projectName && <DropdownMenuItem onSelect={chooseProject}><FolderOpen />{t('harness.chatProject', { project: projectName })}</DropdownMenuItem>}
            {session?.sourceSessionId && <DropdownMenuItem onSelect={() => openSession(session.sourceSessionId!)}><GitBranch />{t('harness.sourceSession')}</DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>,
    }}
    composerLead={<>
      {workspace && view?.queue && <HarnessQueueControls queue={view.queue} running={inProgress} disabled={actionsDisabled} act={act} />}
      {workspace && <ComposerAttachments items={attachments.map((file, index) => ({ key: index + ':' + file.name, label: file.name,
        removeLabel: t('harness.files.remove', { name: file.name }), disabled: actionsDisabled,
        onRemove: () => editAttachments((files) => files.filter((_, position) => position !== index)) }))} />}
      {(visibleReceipt || error || pending && !sending && tracked.error) && (
        <div className="mb-2 flex flex-wrap items-center gap-2 px-2 text-xs text-muted-foreground">
          {visibleReceipt && <p role="status" className="[overflow-wrap:anywhere]">
            {t(visibleReceipt.settings && visibleReceipt.status === 'accepted' ? 'harness.settings.saved' : 'harness.receipt.' + visibleReceipt.status, { harness: name })}
            {visibleReceipt.error && ' · ' + visibleReceipt.error}
          </p>}
          {visibleReceipt?.resultSessionId && <Button type="button" size="sm" variant="outline"
            onClick={() => openSession(visibleReceipt.resultSessionId!)}>{t('harness.openFork')}</Button>}
          {error && <p role="alert" className="text-destructive [overflow-wrap:anywhere]">{error}</p>}
          {pending && !sending && tracked.error && <Button size="sm" variant="outline" type="button" onClick={() => void post(pending.command)}>{t('harness.retry')}</Button>}
        </div>
      )}
      {attachmentNotice && <p role={attachmentNotice.error ? 'alert' : 'status'}
        className={`mx-4 mb-2 text-xs ${attachmentNotice.error ? 'text-destructive' : 'text-muted-foreground'}`}>{attachmentNotice.text}</p>}
    </>}
    composer={<ChatComposer input={draft} onChange={updateDraft} maxLength={HARNESS_TEXT_LIMIT} busy={inProgress} submitMode="merged"
      actionsDisabled={actionsDisabled} sendDisabled={attachmentBusy} allowSendWhileBusy={!zcode || Boolean(settings)} listenForAssistantFocus={false}
      labels={{ input: t('harness.draft'), send: t(sendLabel), stop: t('harness.interrupt') }}
      placeholder={sendLabel === 'harness.send' ? t('harness.placeholder', { harness: name }) : t(sendLabel)}
      tools={workspace && <ComposerToolsButton ref={toolsTrigger} testId="harness-input-tools" open={inputToolsOpen} indicator={attachments.length > 0}
        title={t('harness.files.tools')} onClick={() => setInputToolsOpen(true)} />}
      contextUsage={showContextUsage && <ContextUsageButton ref={usageTrigger} testId="harness-context-usage" stats={usageStats}
        label={`${t('chat:usage.open')} · ${usageValue}`} onClick={() => setUsageOpen(true)} />}
      onSend={(event) => {
        event.preventDefault();
        const text = draft.trim();
        if (attachmentBusy || !text || zcode && inProgress && !settings) return;
        if (attachments.length && !workspace) { setError(t('harness.files.update')); return; }
        if (zcode) act({ operation: 'send', text, ...(settings ? { expectedSettingsRevision: settings.revision } : {}) });
        else if (inProgress && !queueWhileRunning) act({ operation: 'steer', turnId: currentTurn.id, text, ...attachmentInput });
        else if (inProgress) act({ operation: 'enqueue', text, ...attachmentInput, ...(settings ? { expectedSettingsRevision: settings.revision } : {}) });
        else act({ operation: 'send', text, ...attachmentInput, ...(settings ? { expectedSettingsRevision: settings.revision } : {}) });
      }}
      onStop={inProgress ? () => act({ operation: 'interrupt', turnId: currentTurn.id }) : undefined} />}
    overlays={<>
      {workspace && <HarnessWorkspaceTools ref={workspaceTools} endpoint={path} disabled={actionsDisabled} capacity={capacity}
        imageLimit={imageLimit} processing={attachmentBusy} onProcessing={setAttachmentBusy} onNotice={setAttachmentNotice}
        requested={toolRequest} clearRequest={() => {
          if (toolRequest === 'commands' && draft === '/') updateDraft('');
          if (toolRequest === 'files' && /(^|\s)@$/.test(draft)) updateDraft(draft.slice(0, -1).trimEnd());
          setToolRequest(null);
        }} attach={(file) => editAttachments((files) => files.length >= HARNESS_ATTACHMENT_LIMIT ? files : [...files, file])}
        running={inProgress || Boolean(view?.queue?.items.length)} compact={compact} configurePlan={configurePlan} />}
      {workspace && inputToolsOpen && <ConversationSheet title={t('harness.files.tools')} onClose={() => setInputToolsOpen(false)} returnFocus={toolsTrigger}>
        <Surface tone="sheet" className="workspace-rows">
          <Button type="button" variant="row" size="bare" className={toolRow} disabled={actionsDisabled || attachmentBusy || !capacity}
            onClick={() => { workspaceTools.current?.upload(); setInputToolsOpen(false); }}>{t('harness.files.upload')}</Button>
          <Button type="button" variant="row" size="bare" className={toolRow} disabled={actionsDisabled}
            onClick={() => { setInputToolsOpen(false); workspaceTools.current?.open('files'); }}>{t('harness.files.title')}</Button>
          {(compact || configurePlan) && <Button type="button" variant="row" size="bare" className={toolRow} disabled={actionsDisabled}
            onClick={() => { setInputToolsOpen(false); workspaceTools.current?.open('commands'); }}>{t('harness.files.commands')}</Button>}
        </Surface>
      </ConversationSheet>}
      {showContextUsage && usageOpen && <ConversationSheet title={t('harness.context.title')} className="assistant-usage-dialog" onClose={() => setUsageOpen(false)} returnFocus={usageTrigger}>
        <HarnessContextDetails usage={usage} disabled={actionsDisabled || inProgress || Boolean(view?.queue?.items.length)}
          compact={compact && (() => { setUsageOpen(false); compact(); })} />
      </ConversationSheet>}
    </>}>
    <ConversationScroller ref={scroller} followKey={[view, historicalViews, visibleOutgoing.length]}
      holdFollow={() => Boolean(restoringPosition.current)} onScrolledChange={setScrolled}
      onScrollSettled={(scroll, pinned) => {
        readingPosition.current = pinned ? null : { top: scroll.scrollTop, pages: historicalViews.length };
        if (readingPosition.current && scroll.scrollTop <= 24 && !history.isError) loadOlder();
      }}>
          {detailError && <p role="alert" className="text-sm text-destructive [overflow-wrap:anywhere]">{detailError}</p>}
          {detail.data?.historyAvailable && history.hasNextPage && <Button type="button" variant="ghost" size="sm"
            className="mx-auto min-h-11" disabled={history.isFetching} onClick={loadOlder}>
            {t(history.isFetchingNextPage ? 'harness.loadingHistory' : 'harness.moreHistory')}
          </Button>}
          {history.error && <div className="mx-auto flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-destructive">{history.error.message}</p>
            {!history.hasNextPage && <Button type="button" size="sm" variant="outline" onClick={() => void history.refetch()}>{t('harness.retry')}</Button>}
          </div>}
          {historyLoading && !hasMessages && <p role="status" className="text-center text-sm text-muted-foreground">{t('harness.loadingHistory')}</p>}
          {hasMessages ? <HarnessTimeline compact sessionId={id} view={view ?? emptyTimeline} history={historicalViews} name={name} liveMessageId={stream.liveMessageId}
            outgoing={visibleOutgoing.map(({ command, status, error: sendError }) => <li key={command.commandId} data-harness-outgoing={command.commandId}>
              <HarnessUserMessage message={{ text: command.text, attachmentNames: command.attachments?.map((file) => file.name) }}>
                <div className="mt-1 flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
                  <span role="status">{t('harness.receipt.' + status, { harness: name })}{sendError && ' · ' + sendError}</span>
                  {(status === 'rejected' || status === 'expired') && <Button type="button" size="sm" variant="ghost"
                    disabled={Boolean(draft.trim() || attachments.length)} onClick={() => restoreOutgoing(command)}>
                    {t('harness.restoreDraft')}
                  </Button>}
                </div>
              </HarnessUserMessage>
            </li>)}
            approvalControls={<>{planControls}{approvalControls}</>}
            turnControls={codexControls ? (turn, firstMessage) => turn.status !== 'inProgress' && turn.status !== 'unknown' && <HarnessTurnControls
              turn={turn} prompt={firstMessage?.text} disabled={actionsDisabled} settingsRevision={settings?.revision}
              canRerun={currentTurn?.id === turn.id && !view?.queue?.items.length} act={act} /> : undefined} /> : !detailError && !historyLoading && !history.error && <div className="dovun-assistant-welcome">
            <h3>{t('harness.empty', { harness: name })}</h3>
          </div>}
          {!currentTurn && approvalControls}
    </ConversationScroller>
  </ConversationShell>;
}
