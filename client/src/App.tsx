import { PersonalPage } from './components/personal/PersonalPage.js';
import { WorkRailTabs } from './components/layout/WorkRailTabs.js';
import { WorkRailResizeHandle } from './components/layout/WorkRailResizeHandle.js';
import { SheetGrip } from './components/layout/SheetGrip.js';
import { Surface } from '@/components/ui/surface.js';
import { createPortal, flushSync } from 'react-dom';
import { Ellipsis, PanelLeft, Sparkles, X } from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './components/ui/dropdown-menu.js';
import { ListBoard } from './components/board/ListBoard.js';
import { buildChatContext } from './lib/chat-context.js';
import { pageNames, usePageContexts, type ChatContextV3 } from './lib/assistant-context.js';
import { useLibrarySnapshot, patchLibrary } from './components/library/store.js';
import type { AssistantSource } from '../../server/src/domain/assistant-source.js';
import { isOverdue, occursOn } from './lib/schedule.js';
import { inboxFocus } from './lib/inbox-focus.js';
import { focusOriginFromNavigation, hashRouteHead } from './lib/focus-presentation.js';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, statuses, type Status, type Tag, type Task, type TaskPriority, type Topic, type TrashTask, type View } from './lib/api.js';
import { queryKeys, type TaskDraft } from './lib/todo.js';
import { useChat } from './hooks/useChat.js';
import { useEditorRuntime } from './lib/task-editor-runtime.js';
import { createChatStorage } from './lib/chat-storage.js';
import { useHashRoute } from './hooks/useHashRoute.js';
import { useMediaQuery } from './hooks/useMediaQuery.js';
import { useMobileNavigationGesture } from './hooks/useMobileNavigationGesture.js';
import { useScrollChrome } from './hooks/useScrollChrome.js';
import { MobileNavigationDrawer } from './components/layout/MobileNavigationDrawer.js';
import { NavigationDrawerMotion } from './lib/navigation-drawer-motion.js';
import { TaskSheetMotion, type TaskSheetSnap } from './lib/task-sheet-motion.js';
import { useLocalDate, useTasks, useTodoActions } from './hooks/useTodo.js';
import { useWorkspaceEvents } from './hooks/useWorkspaceEvents.js';
import { consumePendingPushOpen, openOrchestrationFromPush, PUSH_OPEN_MESSAGE } from './lib/push-open.js';
import { navigationItems } from './lib/navigation-items.js';
import { lastHarnessSession, type HarnessSessionTarget } from './lib/harness-navigation.js';
import { ConnectionsPage } from './components/workspace/ConnectionsPage.js';
import { ProposalsPage } from './components/workspace/ProposalsPage.js';
import { KnowledgePage } from './components/workspace/KnowledgePage.js';
import { LibraryPage } from './components/library/LibraryPage.js';
import { openDocument } from './components/documents/open.js';
import { SkillsPage } from './components/skills/SkillsPage.js';
import { SkillEditorHost } from './components/skills/SkillEditor.js';
import { UploadQueue } from './components/library/UploadQueue.js';
import { RunsPage } from './components/workspace/HandoffPanel.js';
import { WorktreesPage } from './components/orchestration/WorktreesPage.js';
import { ReviewsPage } from './components/workspace/ReviewsPage.js';
import { TopicListPage } from './components/topics/TopicList.js';
import { TopicModal } from './components/topics/TopicModal.js';
import { TaskDetailPane, type TaskDetailHandle, type TaskDetailMenu } from './components/tasks/TaskExpand.js';
import { type TaskActionProps } from './components/tasks/TaskActionsMenu.js';
import { completeReorder, completeSubsetReorder, menuSiblings, sortTasks } from './components/tasks/task-order.js';
import { SummaryPanel } from './components/board/SummaryPanel.js';
import { BodyText } from './components/shared/BodyText.js';
import { BoardColumn, TaskCard } from './components/board/BoardColumn.js';
import { QuadrantBoard } from './components/board/QuadrantBoard.js';
import { ChatPanel } from './components/chat/ChatPanel.js';
import { SettingsView } from './components/settings/SettingsView.js';
import type { SettingsCategory } from './components/settings/settings-categories.js';
import { TrashPage } from './components/trash/TrashPage.js';
import { ChangesPage } from './components/changes/ChangesPage.js';
import { WorkspaceModal, type WorkspaceModalView } from './components/workspace/WorkspaceModal.js';
import { ActionDialog, type ActionPrompt } from './components/dialogs/ActionDialog.js';
import { QuickCapture, type QuickCaptureHandle } from './components/tasks/QuickCapture.js';
import { TaskFilterMenu, TaskSearchField, describeMenuFilters, type TaskFilters } from './components/tasks/TaskFilterBar.js';
import { TaskCaptureDialog } from './components/tasks/TaskCaptureDialog.js';
import { ListPageHeader } from './components/tasks/ListPageHeader.js';
import { TaskList } from './components/tasks/TaskList.js';
import { useInboxSections } from './components/tasks/InboxSections.js';
import { withSortOrder } from './components/tasks/task-order.js';
import { TagManager } from './components/tasks/TagManager.js';
import { MorePage } from './components/layout/MorePage.js';
import { Sidebar } from './components/layout/Sidebar.js';
import { PlanPage } from './components/plan/PlanPage.js';
import { FocusPage } from './components/focus/FocusPage.js';
import { StatsPage } from './components/stats/StatsPage.js';
import { LearningMapPage } from './components/learning/LearningMapPage.js';
import { FocusChip } from './components/focus/FocusChip.js';
import { FocusProvider } from './components/focus/FocusProvider.js';
import { Button } from './components/ui/button.js';
import { cn } from './lib/utils.js';
import { toast } from 'sonner';
import { t as translate } from './i18n/index.js';
import { BackButton } from '@/components/ui/nav-buttons.js';

const emptyFilters: TaskFilters = { q: '', status: 'all', topic: 'all', dueFrom: '', dueTo: '', tag: '' };

// This TypeScript lib.dom has no moveBefore. Keep the augmentation local.
type MoveBeforeParent = ParentNode & { moveBefore?(node: Node, child: Node | null): void };

/** Move the assistant host only when it is not already in the slot. Returns whether a move happened. */
function moveHost(slot: HTMLElement, host: HTMLElement): boolean {
  if (host.parentNode === slot) return false;
  const move = (slot as MoveBeforeParent).moveBefore;
  if (typeof move === 'function' && host.isConnected && slot.isConnected && host.ownerDocument === slot.ownerDocument) {
    try { move.call(slot, host, null); return true; }
    catch (error) { if (!(error instanceof DOMException)) throw error; }
  }
  slot.appendChild(host);
  return true;
}

const assistantTransitionBounds = new WeakMap<HTMLElement, DOMRect>();

function rememberAssistantTransition(host: HTMLElement) {
  const bounds = host.querySelector<HTMLElement>('[data-testid="ai-assistant"]')?.getBoundingClientRect();
  if (bounds?.width && bounds.height) assistantTransitionBounds.set(host, bounds);
}

/** moveHost plus keeping the chat scroll position and focus, which a plain appendChild resets. */
function relocateHost(slot: HTMLElement, host: HTMLElement) {
  const scroller = host.querySelector<HTMLElement>('[data-chat-scroll]');
  const panel = host.querySelector<HTMLElement>('[data-testid="ai-assistant"]');
  const first = assistantTransitionBounds.get(host) ?? panel?.getBoundingClientRect();
  assistantTransitionBounds.delete(host);
  const top = scroller?.scrollTop;
  const focused = host.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
  if (!moveHost(slot, host)) return;
  if (scroller && top !== undefined) scroller.scrollTop = top;
  focused?.focus({ preventScroll: true });
  if (!panel || !first || !first.width || !first.height || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const last = panel.getBoundingClientRect();
  if (!last.width || !last.height || first.x === last.x && first.y === last.y && first.width === last.width && first.height === last.height) return;
  panel.getAnimations().forEach(animation => animation.cancel());
  panel.animate([
    { opacity: 0.76, transformOrigin: '0 0', transform: `translate(${first.x - last.x}px, ${first.y - last.y}px) scale(${first.width / last.width}, ${first.height / last.height})` },
    { opacity: 1, transformOrigin: '0 0', transform: 'none' },
  ], { duration: 380, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' });
}

function classificationSections(tasks: Task[], topics: Topic[]) {
  const sections: { id: string; name: string; items: Task[] }[] = [];
  const inbox = tasks.filter((task) => !task.topicId);
  if (inbox.length) sections.push({ id: 'inbox', name: translate('app:nav.inbox'), items: inbox });
  const seen = new Set<string>();
  for (const topic of topics) {
    const items = tasks.filter((task) => task.topicId === topic.id);
    if (!items.length) continue;
    seen.add(topic.id);
    sections.push({ id: topic.id, name: topic.name, items });
  }
  const leftovers = new Map<string, { id: string; name: string; items: Task[] }>();
  for (const task of tasks) {
    if (!task.topicId || seen.has(task.topicId)) continue;
    const current = leftovers.get(task.topicId) ?? { id: task.topicId, name: task.topic?.name ?? translate('app:nav.archived'), items: [] };
    current.items.push(task);
    leftovers.set(task.topicId, current);
  }
  return [...sections, ...leftovers.values()];
}

export function App(){
  const runtime=useEditorRuntime();
  return <ScopedApp key={runtime?.scopeKey??'unavailable'} scope={runtime?.scopeKey}/>;
}
function ScopedApp({scope}:{scope:string|undefined}) {
  const [temporaryPersonalScope]=useState(()=>crypto.randomUUID());
  const [chatStorage]=useState(()=>createChatStorage(scope));
  const { t } = useTranslation('app');
  useWorkspaceEvents();
  useEffect(() => {
    const viewport = window.visualViewport;
    const update = () => document.documentElement.style.setProperty('--assistant-viewport-height', `${viewport?.height ?? window.innerHeight}px`);
    update();
    viewport?.addEventListener('resize', update);
    window.addEventListener('resize', update);
    return () => { viewport?.removeEventListener('resize', update); window.removeEventListener('resize', update); document.documentElement.style.removeProperty('--assistant-viewport-height'); };
  }, []);
  const { route, query: routeQuery, knowledgeSection: liveKnowledgeSection, knowledgeTopicId: liveKnowledgeTopicId, knowledgeTopicExplicit: liveKnowledgeTopicExplicit, settingsCategory: liveSettingsCategory, navigate, openHarnessSessions, openKnowledge, openSettings } = useHashRoute();
  const isDesktop = useMediaQuery('(min-width: 1024px)');
  const mobileHarnessDetail = !isDesktop && route === 'runs' && routeQuery.tab === 'sessions' && Boolean(routeQuery.sessionId);
  const wide = useMediaQuery('(min-width: 1280px)');
  const librarySnapshot = useLibrarySnapshot();
  const pageContexts = usePageContexts();
  const [assistantHost] = useState(() => { const host = document.createElement('div'); host.className = 'h-full min-h-0'; return host; });
  const [assistantSlot, setAssistantSlot] = useState<HTMLDivElement | null>(null);
  const [workspaceAssistantSlot, setWorkspaceAssistantSlot] = useState<HTMLDivElement | null>(null);
  const [sourceView, setSourceView] = useState<{ title: string; content: string; kind: string; id: string; topicId?: string | null; revision?: number } | null>(null);
  const [selectedTopicId, setSelectedTopicId] = useState(() => localStorage.getItem('dovun.selectedTopic') ?? '');
  const [chatOpen, setChatOpen] = useState(false);
  const [assistantIdentity, setAssistantIdentity] = useState<'work' | 'study'>(() => (chatStorage.get('assistantIdentity') === 'study' ? 'study' : 'work'));
  const [focusOpen, setFocusOpen] = useState(false);
  const [focusOrigin, setFocusOrigin] = useState<{ hash: string } | null>(null);
  const [assistantOrigin, setAssistantOrigin] = useState<{ route: View; hash: string; context: ChatContextV3; knowledgeSection: ReturnType<typeof useHashRoute>['knowledgeSection']; knowledgeTopicId: string | null; knowledgeTopicExplicit: boolean; settingsCategory: SettingsCategory | null } | null>(null);
  const [assistantPageSlot, setAssistantPageSlot] = useState<HTMLDivElement | null>(null);
  const isAssistantPage = route === 'chat';
  const [drawerSide, setDrawerSide] = useState<'left' | 'right' | null>(null);
  const contextRegion = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { setDrawerSide(null); }, [route, routeQuery.tab, routeQuery.sessionId, isDesktop]);
  const [navigationMotion] = useState(() => new NavigationDrawerMotion());
  const [contextMotion] = useState(() => new NavigationDrawerMotion('right'));
  navigationMotion.onClosed = () => setDrawerSide(side => side === 'left' ? null : side);
  contextMotion.onClosed = () => setDrawerSide(side => side === 'right' ? null : side);
  const openNavigation = () => { if (!drawerSide) { navigationMotion.prepareOpen(); setDrawerSide('left'); } };
  const closeNavigation = () => navigationMotion.close();
  const mobileDrawer = isDesktop ? undefined : {
    region: contextRegion, openGlobal: openNavigation, visible: drawerSide === 'right', motion: contextMotion,
    open: () => { if (!drawerSide && contextRegion.current) { contextMotion.prepareOpen(); setDrawerSide('right'); } },
    close: () => contextMotion.close(),
  };
  const mainRef = useRef<HTMLElement>(null);
  useScrollChrome(mainRef);
  // 手机上助手面板与工作区弹窗互斥：从助手进入弹窗时收起助手；从弹窗内放大到独立页再收缩返回不算进入。
  const assistantResumedRef = useRef(false);
  const workspaceModalShownRef = useRef(false);
  const isFocusPage = route === 'focus';
  useEffect(() => { if (!isAssistantPage) setAssistantOrigin(null); }, [isAssistantPage]);
  useEffect(() => { if (!isFocusPage) setFocusOrigin(null); }, [isFocusPage]);
  useEffect(() => { if (!isDesktop) setFocusOpen(false); }, [isDesktop]);
  const knowledgeSection = isAssistantPage && assistantOrigin ? assistantOrigin.knowledgeSection : liveKnowledgeSection;
  const knowledgeTopicId = isAssistantPage && assistantOrigin ? assistantOrigin.knowledgeTopicId : liveKnowledgeTopicId;
  const knowledgeTopicExplicit = isAssistantPage && assistantOrigin ? assistantOrigin.knowledgeTopicExplicit : liveKnowledgeTopicExplicit;
  const settingsCategory = isAssistantPage && assistantOrigin ? assistantOrigin.settingsCategory : liveSettingsCategory;
  const effectiveRoute = isAssistantPage && assistantOrigin ? assistantOrigin.route : route;
  const [topicForm, setTopicForm] = useState<Partial<Topic> | null>(null);
  const [taskId, setTaskId] = useState('');
  const [layout, setLayout] = useState<'list' | 'board' | 'quadrant'>('list');
  const [showCompleted, setShowCompleted] = useState(false);
  const [sortMode, setSortMode] = useState('manual');
  const taskMenuTrigger = useRef<HTMLButtonElement>(null);
  const [filters, setFilters] = useState<TaskFilters>(emptyFilters);
  const [captureDialogOpen, setCaptureDialogOpen] = useState(false);
  const [boardFlashId, setBoardFlashId] = useState('');
  const clearBoardFlash = useCallback(() => setBoardFlashId(''), []);
  const [dragHintSeen, setDragHintSeen] = useState(() => localStorage.getItem('dovun.dragHintSeen') === '1');
  const [selectedTag, setSelectedTag] = useState('');
  const [prompt, setPrompt] = useState<(ActionPrompt & { resolve: (value: boolean) => void }) | null>(null);
  const topicSaveLock = useRef(false);
  const detailRef = useRef<TaskDetailHandle>(null);
  const [detailSlot, setDetailSlot] = useState<HTMLDivElement | null>(null);
  const [detailDirty, setDetailDirty] = useState(false);
  const captureRef = useRef<QuickCaptureHandle>(null);
  const previousMain = useRef<View>('inbox');
  const workspaceView: WorkspaceModalView | null = ['settings', 'trash', 'changes'].includes(effectiveRoute) ? effectiveRoute as WorkspaceModalView : null;
  const page = workspaceView || isAssistantPage ? previousMain.current : route;
  useEffect(() => { if (!workspaceView && route !== 'chat') previousMain.current = route; }, [route, workspaceView]);
  useEffect(() => { setFilters(emptyFilters); setCaptureDialogOpen(false); setLayout('list'); setSortMode('manual'); setShowCompleted(false); }, [page, selectedTopicId]);
  useEffect(() => { if (selectedTopicId) localStorage.setItem('dovun.selectedTopic', selectedTopicId); }, [selectedTopicId]);
  const confirm = (value: ActionPrompt) => new Promise<boolean>((resolve) => setPrompt({ ...value, resolve }));
  const actions = useTodoActions();
  const queryClient = useQueryClient();
  const reorderEpoch = useRef(0);
  const today = useLocalDate();
  const inboxSections = useInboxSections(today);
  const topicsQuery =useQuery<Topic[]>({ queryKey: queryKeys.topics, queryFn: () => api('/api/topics') });
  const archivedQuery = useQuery<Topic[]>({ queryKey: ['topics', 'archived'], queryFn: () => api('/api/topics?archived=true') });
  const tagsQuery = useQuery<Tag[]>({ queryKey: queryKeys.tags, queryFn: () => api('/api/tags') });
  const trashQuery = useQuery<TrashTask[]>({ queryKey: queryKeys.trash, queryFn: () => api('/api/trash/tasks'), enabled: route === 'trash' });
  const topics = topicsQuery.data ?? [];
  const tags = tagsQuery.data ?? [];
  const selectedTopic = [...topics, ...(archivedQuery.data ?? [])].find((item) => item.id === selectedTopicId);
  useEffect(() => {
    if (topicsQuery.isSuccess && archivedQuery.isSuccess && (!selectedTopicId || ![...(topicsQuery.data ?? []), ...(archivedQuery.data ?? [])].some((topic) => topic.id === selectedTopicId))) setSelectedTopicId(topicsQuery.data[0]?.id ?? '');
  }, [selectedTopicId, topicsQuery.data, topicsQuery.isSuccess, archivedQuery.data, archivedQuery.isSuccess]);
  const knowledgeTopicReady = topicsQuery.isSuccess && archivedQuery.isSuccess && (!selectedTopicId || [...(topicsQuery.data ?? []), ...(archivedQuery.data ?? [])].some((topic) => topic.id === selectedTopicId));
  useEffect(() => {
    if (route !== 'knowledge' || knowledgeTopicExplicit || !knowledgeTopicReady) return;
    openKnowledge(knowledgeSection ?? 'brief', selectedTopicId, 'replace');
  }, [route, knowledgeTopicExplicit, knowledgeTopicReady, knowledgeSection, selectedTopicId, openKnowledge]);
  const topicDetail = useQuery<Topic>({ queryKey: queryKeys.topic(selectedTopicId), queryFn: () => api(`/api/topics/${selectedTopicId}?includeArchived=true`), enabled: Boolean(selectedTopicId) && page === 'board' });
  const briefNotesQuery = useQuery<{ manualNotes: string }>({ queryKey: ['brief-notes', selectedTopicId], queryFn: () => api(`/api/v1/knowledge/brief/notes?topicId=${encodeURIComponent(selectedTopicId)}`), enabled: page === 'board' && Boolean(selectedTopicId) });
  const detail = topicDetail.data ?? selectedTopic;
  const archived = page === 'board' && Boolean(detail?.archivedAt);
  const scoped: boolean = page === 'inbox' || page === 'board';
  const captureScope = page === 'inbox' ? 'inbox' : page === 'today' ? 'today' : 'list';
  const quadrantView = page === 'quadrant' || (page === 'board' && layout === 'quadrant');
  const hasFilters = Boolean((page === 'search' && filters.q) || filters.status !== 'all' || filters.dueFrom || filters.dueTo || filters.tag);
  const params: Record<string, string> = { status: page === 'today' ? 'open' : filters.status, sort: quadrantView ? 'date' : scoped ? sortMode : 'date' };
  if (page === 'inbox' || (!scoped && filters.topic === 'inbox')) params.inbox = 'true';
  if (page === 'board') params.topicId = selectedTopicId;
  else if (!scoped && filters.topic !== 'all' && filters.topic !== 'inbox') params.topicId = filters.topic;
  if (archived) params.includeArchived = 'true';
  if (page === 'search' && filters.q) params.q = filters.q;
  if (filters.dueFrom) params.dueFrom = filters.dueFrom;
  if (filters.dueTo) params.dueTo = filters.dueTo;
  if (page === 'today') params.dueTo = today;
  if (page === 'tags' ? selectedTag : filters.tag) params.tagIds = page === 'tags' ? selectedTag : filters.tag;
  const taskPage = ['inbox', 'board', 'quadrant', 'today', 'search', 'tags'].includes(page);
  const tasksQuery = useTasks(params, taskPage && (page !== 'board' || Boolean(selectedTopicId)) && (page !== 'tags' || Boolean(selectedTag)));
  const tasks = tasksQuery.data ?? [];
  const taggedSections = page === 'tags' && selectedTag ? classificationSections(tasks, topics) : [];
  const contextPage = workspaceView ?? page;
  const contextTopicId = contextPage === 'knowledge' ? (knowledgeTopicExplicit ? knowledgeTopicId ?? '' : selectedTopicId) : contextPage === 'board' ? selectedTopicId : '';
  const taskContext = !workspaceView && taskId ? pageContexts.get('task')?.value : undefined;
  const baseContext = buildChatContext({ page: contextPage, topicId: contextTopicId, taskId: workspaceView ? '' : taskId, today });
  const pageContext: ChatContextV3 = {
    ...baseContext, schemaVersion: 3, label: contextPage === 'board' ? selectedTopic?.name ?? t('nav.topics') : pageNames[contextPage] ?? contextPage,
    section: contextPage === 'knowledge' ? knowledgeSection ?? 'brief' : null, mode: 'follow',
    taskRevision: null, materialRevision: null,
    ...(contextPage === 'knowledge' ? { scope: contextTopicId ? { kind: 'topic' as const, topicId: contextTopicId } : { kind: 'inbox' as const } } : {}), selectedMaterialIds: [], pageState: {}, attachments: [],
    ...(taskPage && !workspaceView ? {
      scope: params.inbox ? { kind: 'inbox' as const } : params.topicId ? { kind: 'topic' as const, topicId: params.topicId } : { kind: 'all' as const },
      taskFilter: (contextPage === 'tags' && !selectedTag) || (contextPage === 'board' && !selectedTopicId) ? null : { status: params.status as 'open' | 'all', sort: params.sort as 'manual' | 'date', ...(params.q ? { q: params.q } : {}), ...(params.dueFrom ? { dueFrom: params.dueFrom } : {}), ...(params.dueTo ? { dueTo: params.dueTo } : {}), ...(params.tagIds ? { tagIds: [params.tagIds] } : {}), ...(archived ? { includeArchived: true } : {}) },
      selectedTaskIds: baseContext.selectedTaskIds,
      pageState: { layout, showCompleted },
    } : {}),
    ...(contextPage === 'library' ? { materialId: librarySnapshot.preview?.materialId ?? null, materialRevision: librarySnapshot.preview?.revision ?? null, materialVersionMode: librarySnapshot.preview?.revision == null ? 'latest' as const : 'historical' as const, selectedMaterialIds: librarySnapshot.selectedIds, pageState: { query: librarySnapshot.query, folderId: librarySnapshot.folderId, tagIds: librarySnapshot.tagIds, kind: librarySnapshot.kind, libraryView: librarySnapshot.view, taskTopicId: librarySnapshot.taskTopicId } } : {}),
    ...(contextPage === 'library' ? pageContexts.get('library-list')?.value : {}),
    ...pageContexts.get(contextPage)?.value,
    ...(taskContext?.taskId === taskId ? taskContext : {}),
    ...(sourceView ? { page: sourceView.kind === 'help' ? sourceView.id : sourceView.kind === 'memory' ? 'knowledge' : 'chat', label: sourceView.title, section: sourceView.kind, scope: sourceView.kind === 'memory' ? sourceView.topicId ? { kind: 'topic' as const, topicId: sourceView.topicId } : { kind: 'inbox' as const } : { kind: 'all' as const }, taskId: null, taskRevision: null, taskFilter: null, materialId: null, materialRevision: null, selectedMaterialIds: [], selectedTaskIds: [], pageState: { selectedId: sourceView.id, ...(sourceView.revision ? { selectedRevision: sourceView.revision } : {}) } } : {}),
  };
  const assistantContext: ChatContextV3 = isAssistantPage
    ? assistantOrigin?.context ?? { ...buildChatContext({ page: 'chat', topicId: '', taskId: '', today }), schemaVersion: 3, label: t('shell.assistant'), section: null, mode: 'follow', taskRevision: null, materialRevision: null, selectedMaterialIds: [], pageState: {}, attachments: [] }
    : pageContext;
  const chat = useChat({ pageContext: assistantContext, selectedTopicId: assistantContext.scope.kind === 'topic' ? assistantContext.scope.topicId : '', taskId, view: isAssistantPage ? 'chat' : page, identityId: assistantIdentity, historyEnabled: route !== 'personal', contextPreviewEnabled: route !== 'personal' && (chatOpen || isAssistantPage), onIdentityResolved: (identity) => { setAssistantIdentity(identity); }, onError: (message) => { if (message) toast.error(message); } });
  // Keep each identity's current conversation and composer in this authenticated session.
  const switchAssistantIdentity = (identity: string) => {
    const next = identity === 'study' ? 'study' : 'work';
    return chat.switchIdentity(next);
  };
  const askLearningAssistant = () => {
    if (assistantIdentity !== 'study' && !switchAssistantIdentity('study')) return false;
    setChatOpen(true);
    return true;
  };
  // Updated every render so the slot ref's cleanup (which runs after this render) sees the fallback that belongs to it.
  const assistantHostFallback = useRef<HTMLDivElement | null>(null);
  assistantHostFallback.current = isAssistantPage ? assistantPageSlot : assistantSlot;
  const workspaceAssistantSlotRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) { setWorkspaceAssistantSlot(null); return; }
    setWorkspaceAssistantSlot(node);
    return () => {
      const target = assistantHostFallback.current;
      if (assistantHost.parentNode === node && target && target.isConnected && !node.contains(target)) relocateHost(target, assistantHost);
      setWorkspaceAssistantSlot(null);
    };
  }, [assistantHost]);
  useLayoutEffect(() => {
    const slot = isAssistantPage ? assistantPageSlot : workspaceView ? workspaceAssistantSlot : assistantSlot;
    if (!slot || !slot.isConnected) return;
    relocateHost(slot, assistantHost);
  }, [assistantSlot, workspaceAssistantSlot, workspaceView, assistantHost, isAssistantPage, assistantPageSlot]);
  const transitionFromDetail = (action: () => void) => {
    if (taskId && detailRef.current) detailRef.current.requestTransition(action);
    else action();
  };
  const navigateSafely = (view: View) => {
    transitionFromDetail(() => {
    setAssistantOrigin(null);
    if (view === 'chat') setChatOpen(false);
    if (view === 'focus') {
      const origin = focusOriginFromNavigation(window.location.hash);
      if (origin) setFocusOrigin(origin);
      setFocusOpen(false);
    }
    setSourceView(null);
    setTaskId('');
    if (view === 'knowledge') { openKnowledge('brief', selectedTopicId); return; }
    navigate(view);
  });
  };
  const openHarnessSafely = (target?: HarnessSessionTarget) => transitionFromDetail(() => {
    setAssistantOrigin(null);
    setSourceView(null);
    setTaskId('');
    openHarnessSessions(target);
  });
  const selectTopic = (id: string) => transitionFromDetail(() => { setSourceView(null); setTaskId(''); setSelectedTopicId(id); navigate('board'); });
  const openTask = (id: string) => {
    if (id === taskId) { setFocusOpen(false); setChatOpen(false); return; }
    transitionFromDetail(() => { setSourceView(null); setTaskId(id); setFocusOpen(false); setChatOpen(false); });
  };
  const openLinkedTask = async (id: string) => {
    if (id === taskId) { setFocusOpen(false); setChatOpen(false); return; }
    if (taskId && detailRef.current) {
      const saved = await detailRef.current.ensureSaved();
      if (!saved) return;
    }
    setSourceView(null);
    setTaskId(id);
    setFocusOpen(false);
    setChatOpen(false);
  };
  const openChat = () => {
    setFocusOpen(false);
    if (hashRouteHead(window.location.hash) !== 'chat') setChatOpen(true);
    requestAnimationFrame(() => window.dispatchEvent(new Event('dovun-focus-assistant')));
  };
  const openContextAssistant = () => {
    if (route === 'personal') { navigateSafely('chat'); return; }
    if (hashRouteHead(window.location.hash) === 'learning' && !askLearningAssistant()) return;
    openChat();
  };
  const contextAssistantRef = useRef(openContextAssistant);
  contextAssistantRef.current = openContextAssistant;
  const openHarnessRef = useRef(openHarnessSafely);
  openHarnessRef.current = openHarnessSafely;
  const expandAssistant = () => {
    rememberAssistantTransition(assistantHost);
    setAssistantOrigin({ route, hash: window.location.hash, context: structuredClone(pageContext), knowledgeSection, knowledgeTopicId, knowledgeTopicExplicit, settingsCategory });
    navigate('chat');
  };
  const shrinkAssistant = () => {
    if (!assistantOrigin) return;
    rememberAssistantTransition(assistantHost);
    assistantResumedRef.current = true;
    window.location.hash = assistantOrigin.hash || `/${assistantOrigin.route}`;
    setChatOpen(true);
  };
  const expandFocus = () => {
    setFocusOrigin({ hash: window.location.hash || '#/inbox' });
    setFocusOpen(false);
    navigate('focus');
  };
  const shrinkFocus = () => {
    if (!focusOrigin) return;
    window.location.hash = focusOrigin.hash || '#/inbox';
    if (isDesktop) setFocusOpen(true);
  };
  const openFocus = () => {
    const hash = window.location.hash;
    if (hashRouteHead(hash) === 'focus') return;
    if (window.matchMedia('(min-width: 1024px)').matches) {
      setChatOpen(false);
      setFocusOpen(true);
      return;
    }
    setFocusOrigin({ hash: hash || '#/inbox' });
    setFocusOpen(false);
    navigate('focus');
  };
  useEffect(() => {
    // Learning actions switch identity before attaching their reference. Opening
    // the panel must not start a second conversation and clear that attachment.
    const open = () => openChat();
    const openApproval = () => openChat();
    const focus = () => openFocus();
    const shortcut = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'l') { event.preventDefault(); contextAssistantRef.current(); }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'h') { event.preventDefault(); openHarnessRef.current(lastHarnessSession() ?? undefined); }
    };
    window.addEventListener('dovun-adjust-approval', openApproval);
    window.addEventListener('dovun-open-assistant', open);
    window.addEventListener('dovun-open-focus', focus);
    window.addEventListener('keydown', shortcut);
    return () => { window.removeEventListener('dovun-adjust-approval', openApproval); window.removeEventListener('dovun-open-assistant', open); window.removeEventListener('dovun-open-focus', focus); window.removeEventListener('keydown', shortcut); };
  }, []);
  const sourceHandler = useRef((source: AssistantSource) => {});
  sourceHandler.current = (source) => {
    void api<{ title: string; content: string; kind: string; id: string; topicId?: string | null }>(`/api/v1/assistant/sources/${source.kind}/${encodeURIComponent(source.id)}${source.revision ? `?revision=${source.revision}` : ''}`).then((resolved) => {
      transitionFromDetail(() => {
        if (source.kind === 'task') { setSourceView(null); setTaskId(source.id); setFocusOpen(false); }
        else if (source.kind === 'material') { setSourceView(null); setTaskId(''); patchLibrary({ preview: { materialId: source.id, revision: source.revision ?? null, chunkId: null } }); openDocument({ resourceId: source.id, revision: source.revision ?? null, title: resolved.title }); }
        else { setTaskId(''); setSourceView(resolved); }
        if ((workspaceView || isAssistantPage) && source.kind !== 'material') {
          setAssistantOrigin(null);
          navigate(previousMain.current);
          setChatOpen(isDesktop);
        }
        if (!isDesktop || source.kind === 'task') setChatOpen(false);
      });
    }).catch((error) => toast.error(error instanceof Error ? error.message : t('shell.sourceUnreadable')));
  };
  useEffect(() => {
    const handler = (event: Event) => sourceHandler.current((event as CustomEvent<AssistantSource>).detail);
    window.addEventListener('dovun-open-source', handler);
    return () => window.removeEventListener('dovun-open-source', handler);
  }, []);
  const markDragHint = () => { localStorage.setItem('dovun.dragHintSeen', '1'); setDragHintSeen(true); };
  const newTopic = () => setTopicForm({ name: '', description: '', color: 'slate', isExploration: false });
  const createTask = (input: { title: string; topicId: string | null; parentId: string | null } & Partial<TaskDraft>) => actions.create(input, input.parentId);
  const captureTask = (input: { title: string; topicId: string | null; parentId: string | null }) => createTask({ ...input, ...(page === 'today' ? { dueDate: today } : {}) });
  const patchTask = async (task: Task, changes: Partial<TaskDraft>): Promise<Task | undefined> => {
    const keys = [task.parentId, changes.parentId, ...(task.children ?? tasks.filter((child) => child.parentId === task.id)).map((child) => child.id)].filter(Boolean) as string[];
    try { return (await actions.patch(task.id, { ...changes, expectedRevision: task.revision }, keys)).data; }
    catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'SUBTASKS_INCOMPLETE') throw error;
      if (await confirm({ title: t('shell.completeSubtasksTitle'), description: t('shell.completeSubtasksDescription'), confirm: t('shell.completeSubtasks') })) return (await actions.patch(task.id, { ...changes, completeChildren: true, expectedRevision: task.revision }, keys)).data;
      return undefined;
    }
  };
  const toggleTask = (task: Task) => patchTask(task, { status: task.status === 'done' ? 'todo' : 'done' });
  const moveTask = (task: Task, topicId: string | null) => patchTask(task, { topicId });
  const moveQuadrant = async (task: Task, priority: TaskPriority) => {
    const lists = queryClient.getQueriesData<Task[]>({ queryKey: queryKeys.tasks });
    const details = queryClient.getQueriesData<Task>({ queryKey: ['task'] });
    const next = (item: Task) => item.id === task.id ? { ...item, priority } : item;
    queryClient.setQueriesData<Task[]>({ queryKey: queryKeys.tasks }, (old) => Array.isArray(old) ? old.map(next) : old);
    queryClient.setQueriesData<Task>({ queryKey: ['task'] }, (old) => old ? next(old) : old);
    try { await patchTask(task, { priority }); }
    catch {
      for (const [key, data] of lists) queryClient.setQueryData(key, data);
      for (const [key, data] of details) queryClient.setQueryData(key, data);
    }
  };
  const reorder = (group: Task[], parentId: string | null, message = t('shell.orderSaved')) => {
    const epoch = ++reorderEpoch.current;
    const order = new Map(group.map((task, index) => [task.id, index]));
    const lists = queryClient.getQueriesData<Task[]>({ queryKey: queryKeys.tasks });
    const details = queryClient.getQueriesData<Task>({ queryKey: ['task'] });
    const apply = () => {
      queryClient.setQueriesData<Task[]>({ queryKey: queryKeys.tasks }, (old) => Array.isArray(old) ? old.map((task) => withSortOrder(task, order)) : old);
      queryClient.setQueriesData<Task>({ queryKey: ['task'] }, (old) => old && typeof old === 'object' && 'id' in old ? withSortOrder(old, order) : old);
    };
    apply();
    void Promise.all([
      queryClient.cancelQueries({ queryKey: queryKeys.tasks }),
      queryClient.cancelQueries({ queryKey: ['task'] }),
    ]).then(() => { if (reorderEpoch.current === epoch) apply(); });
    return actions.write('/api/tasks/reorder', 'POST', { topicId: group[0]?.topicId ?? null, parentId, orderedTaskIds: group.map((task) => task.id), expectedRevisions: Object.fromEntries(group.map((task) => [task.id, task.revision])) }, [...group.map((task) => task.id), ...(parentId ? [parentId] : [])], message || undefined).catch(async (error) => {
      if (reorderEpoch.current === epoch) reorderEpoch.current += 1;
      for (const [key, data] of lists) queryClient.setQueryData(key, data);
      for (const [key, data] of details) queryClient.setQueryData(key, data);
      await Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.tasks }), queryClient.invalidateQueries({ queryKey: ['task'] })]).catch(() => undefined);
      throw error;
    });
  };
  const nest = (task: Task, parentId: string | null, orderedIds: string[]) => {
    const epoch = ++reorderEpoch.current;
    const lists = queryClient.getQueriesData<Task[]>({ queryKey: queryKeys.tasks });
    const details = queryClient.getQueriesData<Task>({ queryKey: ['task'] });
    const parent = tasks.find((item) => item.id === parentId);
    const topicId = parent ? parent.topicId : task.topicId;
    const order = new Map(orderedIds.map((id, index) => [id, index]));
    const patchTaskPlacement = (item: Task): Task => {
      const sortOrder = order.get(item.id);
      let next = item.id === task.id ? { ...item, parentId, topicId, ...(sortOrder === undefined ? {} : { sortOrder }) } : sortOrder === undefined ? item : { ...item, sortOrder };
      if (!item.children) return next;
      const children = item.children.filter((child) => child.id !== task.id).map(patchTaskPlacement);
      if (item.id !== parentId) return { ...next, children };
      const placed = { ...task, parentId, topicId, sortOrder: order.get(task.id) ?? 0 };
      return { ...next, children: [...children, placed].sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0) || left.id.localeCompare(right.id)) };
    };
    const apply = () => {
      queryClient.setQueriesData<Task[]>({ queryKey: queryKeys.tasks }, (old) => Array.isArray(old) ? old.map(patchTaskPlacement) : old);
      queryClient.setQueriesData<Task>({ queryKey: ['task'] }, (old) => old && typeof old === 'object' && 'id' in old ? patchTaskPlacement(old) : old);
    };
    apply();
    void Promise.all([
      queryClient.cancelQueries({ queryKey: queryKeys.tasks }),
      queryClient.cancelQueries({ queryKey: ['task'] }),
    ]).then(() => { if (reorderEpoch.current === epoch) apply(); });
    const restore = async () => {
      if (reorderEpoch.current === epoch) reorderEpoch.current += 1;
      for (const [key, data] of lists) queryClient.setQueryData(key, data);
      for (const [key, data] of details) queryClient.setQueryData(key, data);
      await Promise.all([queryClient.invalidateQueries({ queryKey: queryKeys.tasks }), queryClient.invalidateQueries({ queryKey: ['task'] })]).catch(() => undefined);
    };
    return (async () => {
      try {
        const updated = (await actions.write<Task>(`/api/tasks/${task.id}`, 'PATCH', { parentId, expectedRevision: task.revision }, [task.id, parentId, task.parentId].filter((id): id is string => Boolean(id)), parentId ? t('shell.nowSubtask') : t('shell.nowRoot'))).data;
        if (orderedIds[orderedIds.length - 1] === task.id) return;
        const byId = new Map(tasks.map((item) => [item.id, item]));
        const group = orderedIds.map((id) => id === task.id ? { ...updated, parentId, topicId: updated.topicId ?? topicId } : byId.get(id)).filter((item): item is Task => Boolean(item));
        await reorder(group, parentId, '');
      } catch (error) {
        await restore();
        throw error;
      }
    })();
  };
  const deleteTask = async (task: Task) => {
    const latest = await api<Task>(`/api/tasks/${task.id}`);
    const children = latest.children ?? [];
    if (!await confirm({ title: t('confirm.deleteTask'), description: children.length ? t('confirm.deleteTaskWithChildren', { title: task.title, count: children.length, list: children.map((child) => `• ${child.title}`).join('\n') }) : t('confirm.deleteTaskDescription', { title: task.title }), confirm: t('confirm.moveToTrash'), destructive: true })) return;
    await actions.write(`/api/tasks/${task.id}`, 'DELETE', undefined, [task.id, ...children.map((child) => child.id)], t('shell.taskTrashed'), { coalesce: 'trash', labelKey: 'todo.taskTrashed', danger: true });
    if (taskId === task.id) setTaskId('');
  };
  const archiveTopic = async (topic: Partial<Topic>) => {
    if (!await confirm({ title: t('confirm.archiveList'), description: t('confirm.archiveListDescription', { name: topic.name }), confirm: t('confirm.archiveList') })) return;
    await actions.write(`/api/topics/${topic.id}/archive`, 'POST', undefined, [topic.id!], t('shell.listArchived'));
    setTopicForm(null); navigate('inbox');
  };
  const saveTopic = async () => {
    if (!topicForm?.name?.trim() || topicSaveLock.current) return;
    topicSaveLock.current = true;
    try {
      const response = await actions.write<Topic>(topicForm.id ? `/api/topics/${topicForm.id}` : '/api/topics', topicForm.id ? 'PATCH' : 'POST', { expectedRevision: topicForm.revision, name: topicForm.name.trim(), description: topicForm.description ?? '', color: topicForm.color ?? 'slate', isExploration: topicForm.isExploration ?? false, ...(topicForm.goal !== undefined ? { goal: topicForm.goal } : {}), ...(topicForm.goalDueDate !== undefined ? { goalDueDate: topicForm.goalDueDate || null } : {}) }, [topicForm.id ?? 'topic-create'], topicForm.id ? t('shell.listUpdated') : t('shell.listCreated'));
      setTopicForm(null); selectTopic(response.data.id);
    } catch { /* Keep the form available. */ } finally { topicSaveLock.current = false; }
  };
  const permanentDelete = async (task: TrashTask) => {
    const children = (trashQuery.data ?? []).filter((child) => child.parentId === task.id);
    const descendants = new Map([...(task.children ?? []), ...children].map((child) => [child.id, child]));
    if (!await confirm({ title: t('confirm.deleteForeverTitle'), description: descendants.size ? t('confirm.deleteForeverWithChildren', { title: task.title, count: descendants.size, list: [...descendants.values()].map((child) => `• ${child.title}`).join('\n') }) : t('confirm.deleteForever', { title: task.title }), confirm: t('confirm.deleteForeverAction'), destructive: true })) return;
    await actions.write(`/api/trash/tasks/${task.id}/permanent`, 'DELETE', undefined, [task.id, ...descendants.keys()], t('shell.taskDeletedForever'));
  };
  const run = (work: Promise<unknown>) => { void work.catch((error) => { if (!(error instanceof ApiError)) toast.error(error instanceof Error ? error.message : t('action.failed')); }); };
  const rowMenu: TaskActionProps = { topics, tags, onOpen: openTask, onToggle: toggleTask, onMove: moveTask, onDelete: (task: Task) => run(deleteTask(task)), onSave: patchTask, onCreate: createTask, readonly: archived, busy: actions.pending, textDirty: detailDirty };
  const listProps = { ...rowMenu, selectedTaskId: taskId };
  // 详情页的「任务操作」与任务行共用处理函数；“上移/下移”取同一分组，提交前同样补全成完整同级顺序。
  const foldDone = scoped && !hasFilters;
  const manualSort = foldDone && sortMode === 'manual';
  // Inbox v2 groups (display only). Root "move up/down" stays inside the task's group, like a drag does.
  const inboxGrouped = page === 'inbox' && !(scoped && layout === 'board');
  const rawSiblings = taskId && manualSort ? menuSiblings(sortTasks(tasks), taskId, foldDone) : null;
  const sectionTask = inboxGrouped && rawSiblings ? tasks.find((task) => task.id === taskId) : undefined;
  const sectionIds = new Set(tasks.map((task) => task.id));
  const groupedRoot = Boolean(sectionTask && sectionTask.status !== 'done' && !(sectionTask.parentId && sectionIds.has(sectionTask.parentId)));
  const siblingGroup = rawSiblings && groupedRoot && sectionTask ? rawSiblings.group.filter((task) => inboxSections.of(task) === inboxSections.of(sectionTask)) : rawSiblings?.group;
  const siblings = rawSiblings && siblingGroup ? { group: siblingGroup, index: siblingGroup.findIndex((task) => task.id === taskId) } : null;
  const subsetGroup = groupedRoot && Boolean(rawSiblings && siblingGroup && siblingGroup.length < rawSiblings.group.length);
  const reorderSiblings = (moved: Task[], parentId: string | null) => reorder((subsetGroup && parentId === null ? completeSubsetReorder : completeReorder)(sortTasks(tasks), moved, parentId), parentId);
  const detailMenu: TaskDetailMenu = { ...rowMenu, onReorder: siblings && !archived ? reorderSiblings : undefined, group: siblings?.group ?? [], index: siblings?.index ?? 0 };
  // Expanding the assistant from Plan leaves that visit in place.
  const planVisible = page === 'plan' && !workspaceView && (!isAssistantPage || assistantOrigin?.route === 'plan') && !sourceView;
  const planProps = { onCreate: createTask, topics, tags, onOpen: openTask, onToggle: toggleTask, onSave: patchTask, onDelete: (task: Task) => run(deleteTask(task)), busy: actions.pending, visible: planVisible, detailOpen: Boolean(taskId) };

  const title = page === 'board' ? detail?.name ?? t('shell.selectList') : navigationItems.find((item) => item.view === page)?.label ?? t('shell.workspace');
  const updateFilter = (patch: Partial<TaskFilters>) => setFilters((current) => ({ ...current, ...patch }));
  const todayGroups = [{ name: t('shell.overdue'), items: tasks.filter((task) => isOverdue(task, today)) }, { name: t('nav.today'), items: tasks.filter((task) => occursOn(task, today) && Boolean(task.scheduledStart)) }, { name: t('shell.laterToday'), items: tasks.filter((task) => occursOn(task, today) && !task.scheduledStart) }].filter((group) => group.items.length);
  const showDragHint = !hasFilters && !archived && sortMode === 'manual' && (!dragHintSeen || tasks.length === 0);
  // List page in Board layout. Board columns cannot be reordered or dragged, so the reorder hints do not apply there.
  const listBoardView = page === 'board' && layout === 'board' && Boolean(detail);
  const showHint = scoped && layout === 'list' && (hasFilters || archived || sortMode !== 'manual' || showDragHint);
  const hintText = hasFilters ? t('shell.filterSortLocked') : archived ? t('shell.restoreToEdit') : sortMode !== 'manual' ? t('shell.manualSortHint') : t('shell.dragHint');
  const listLayout = page !== 'board' && page !== 'today' && page !== 'tags' && !quadrantView && !(scoped && layout === 'board');
  // Every task page uses Today's "···" menu at the end of the title row; the search keyword and tag chips stay outside.
  // Clearing resets filters only: the search keyword, sort, layout and "show completed" are kept.
  const clearFilters = () => setFilters((current) => ({ ...emptyFilters, q: current.q }));
  // Today shows only the dot (its reference design); other task pages also show a visible summary line with a clear link.
  const filterSummary = page === 'today' ? '' : describeMenuFilters(page, scoped, filters, topics, tags).summary;
  const briefNotes = (briefNotesQuery.data?.manualNotes ?? '').trim();
  // 手机四象限要占满一屏，页面容器另有样式。
  const mobileQuadrant = quadrantView && !isDesktop;
  // Inbox v2 focus line counts, from the already loaded inbox tasks; hidden while filters narrow the list.
  const inboxFocusData = page === 'inbox' && !hasFilters && !tasksQuery.isLoading && !tasksQuery.error ? inboxFocus(tasks, today) : undefined;
  const boardMenuFooter = page === 'board' && detail && !archived ? <><DropdownMenuSeparator /><DropdownMenuItem onSelect={() => setTopicForm(detail)}>{t('tasks:listPageHeader.editListItem')}</DropdownMenuItem></> : undefined;
  const filterBar = <TaskFilterMenu triggerRef={taskMenuTrigger} key={`${page}:${selectedTopicId}`} page={page} scoped={scoped} filters={filters} topics={topics} tags={tags} onChange={updateFilter} onClear={clearFilters} showCompleted={quadrantView ? { checked: showCompleted, onChange: setShowCompleted } : undefined} sort={scoped && !quadrantView ? { value: sortMode, onChange: setSortMode } : undefined} view={scoped ? { layout, onChange: setLayout } : undefined} footer={boardMenuFooter} />;
  const taskList = <TaskList {...listProps} sections={inboxGrouped ? inboxSections : undefined} tasks={tasks} foldDone={foldDone} hierarchical={manualSort} onDragSettled={markDragHint} onReorder={manualSort && !archived ? reorder : undefined} onNest={manualSort && !archived ? nest : undefined} />;
  // New task from the board header: same dialog and create path as Today; the new card is highlighted in the To do column.
  const createBoardTask = async (input: { title: string; topicId: string | null; parentId: string | null }) => {
    const result = await createTask(input);
    if (result?.data?.id) setBoardFlashId(result.data.id);
    return result;
  };
  const listBoard = listBoardView && (tasksQuery.error ? <p role="alert" className="text-destructive">{tasksQuery.error.message}</p> : <ListBoard key={selectedTopicId} tasks={tasks} today={today} loading={tasksQuery.isLoading} filtered={hasFilters} statusFilter={filters.status} selectedTaskId={taskId} flashId={boardFlashId} onFlashed={clearBoardFlash} onClearFilters={() => { clearFilters(); taskMenuTrigger.current?.focus(); }} run={run} topics={topics} tags={tags} readonly={archived} busy={actions.pending} textDirty={detailDirty} onOpen={openTask} onToggle={toggleTask} onMove={moveTask} onDelete={(item) => run(deleteTask(item))} onSave={patchTask} onCreate={createTask} />);
  const taskContent = <div className={`dovun-task-content mx-auto max-w-5xl p-4 pb-10 sm:p-6${page === 'today' ? ' is-today' : ''}${page === 'inbox' ? ' dovun-inbox' : ''}${mobileQuadrant ? ' is-mobile-quadrant' : ''}${listBoardView ? ' is-list-board' : ''}`}>
    <ListPageHeader page={page} title={title} archived={archived} today={today} detail={detail} briefNotes={briefNotes} filterSummary={filterSummary} onClearFilters={() => { clearFilters(); taskMenuTrigger.current?.focus(); }} onOpenKnowledge={() => navigateSafely('knowledge')} onNewTask={() => { if (page === 'today' || listBoardView) setCaptureDialogOpen(true); else captureRef.current?.focus(); }} filterBar={filterBar} inbox={inboxFocusData} />
    {page === 'board' && detail && <SummaryPanel detail={detail} busy={actions.pending} onConfirm={archived ? undefined : (action) => run(actions.write(`/api/topics/${detail.id}/summary/${action}`, 'POST', undefined, [detail.id], action === 'confirm' ? t('shell.summaryConfirmed') : t('shell.draftDiscarded')))} />}
    {page === 'board' && !detail ? <Button onClick={newTopic}>{t('shell.newList')}</Button> : <>
      {(!listLayout || page === 'inbox') && scoped && !archived && page !== 'board' && <QuickCapture ref={captureRef} key={`${page}.${selectedTopicId}`} draftScope={captureScope} topicId={page === 'inbox' || page === 'today' ? null : selectedTopicId} inbox={page === 'inbox'} onCreate={captureTask} />}
      {page === 'tags' && <TagManager tags={tags} selected={selectedTag} onSelect={setSelectedTag} confirm={confirm} />}
      {page === 'search' && <TaskSearchField value={filters.q} onChange={(q) => updateFilter({ q })} />}
      {page === 'today' && <TaskCaptureDialog open={captureDialogOpen} onOpenChange={setCaptureDialogOpen} title={t('shell.newTodayTask')} description={t('shell.newTodayTaskHint')} draftScope={captureScope} topicId={null} onCreate={captureTask} />}
      {!listLayout && showHint && <p className="mb-3 text-xs text-muted-foreground">{hintText}</p>}
      {listBoardView && !archived && <TaskCaptureDialog open={captureDialogOpen} onOpenChange={setCaptureDialogOpen} title={t('tasks:listPageHeader.newTask')} description={t('tasks:listPageHeader.newTaskHint', { name: detail?.name ?? '' })} draftScope={captureScope} topicId={selectedTopicId} onCreate={createBoardTask} />}
      {page === 'board' && !archived && !listBoardView && <QuickCapture ref={captureRef} key={`${page}.${selectedTopicId}`} draftScope={captureScope} variant="row" topicId={selectedTopicId} onCreate={createTask} />}
      {listBoardView ? listBoard : listLayout && inboxGrouped ? <section className="inbox-groups" data-testid="inbox-groups">{showHint && <p className="px-2 pb-1 pt-1 text-xs text-muted-foreground">{hintText}</p>}{tasksQuery.isLoading ? <p className="py-12 text-center text-muted-foreground">{t('shell.loadingTasks')}</p> : tasksQuery.error ? <p role="alert" className="text-destructive">{tasksQuery.error.message}</p> : taskList}</section> : listLayout ?<Surface as="section" tone="sheet" className={cn("list-surface rounded-2xl p-1.5 sm:p-2", page === "inbox" && "inbox-task-surface")}>{scoped && !archived && page !== 'inbox' && <QuickCapture ref={captureRef} key={`${page}.${selectedTopicId}`} draftScope={captureScope} topicId={selectedTopicId} inbox={false} onCreate={captureTask} />}{showHint && <p className="px-2 pb-1 pt-1 text-xs text-muted-foreground">{hintText}</p>}{tasksQuery.isLoading ? <p className="py-12 text-center text-muted-foreground">{t('shell.loadingTasks')}</p> : tasksQuery.error ? <p role="alert" className="text-destructive">{tasksQuery.error.message}</p> : taskList}</Surface> : tasksQuery.isLoading ? <p className="py-12 text-center text-muted-foreground">{t('shell.loadingTasks')}</p> : tasksQuery.error ? <p role="alert" className="text-destructive">{tasksQuery.error.message}</p> : page === 'today' ? (todayGroups.length ? <div className="space-y-6">{todayGroups.map((group) => <section key={group.name}><h2 className="mb-3 text-sm font-semibold">{group.name} · {group.items.length}</h2><TaskList {...listProps} tasks={group.items} /></section>)}</div> : <p className="py-12 text-center text-sm text-muted-foreground">{t('shell.noTasks')}</p>) : quadrantView ? <QuadrantBoard tasks={tasks} showCompleted={showCompleted} onShowCompleted={setShowCompleted} showCompletedToggle={false} onMoveQuadrant={moveQuadrant} topics={topics} tags={tags} selectedTaskId={taskId} readonly={archived} busy={actions.pending} textDirty={detailDirty} onOpen={openTask} onToggle={toggleTask} onMove={moveTask} onDelete={(item) => run(deleteTask(item))} onSave={patchTask} onCreate={createTask} /> : scoped && layout === 'board' ? <div className="mt-5 flex gap-3 overflow-x-auto pb-4 snap-x snap-mandatory md:grid md:grid-cols-2 md:overflow-visible xl:grid-cols-4">{statuses.map(({ value, label }) => <BoardColumn key={value} label={label} count={tasks.filter((task) => task.status === value).length}>{tasks.filter((task) => task.status === value).map((task) => <TaskCard key={task.id} task={task} topics={topics} tags={tags} selected={taskId === task.id} readonly={archived} busy={actions.pending} textDirty={detailDirty} onOpen={openTask} onToggle={toggleTask} onMove={moveTask} onDelete={(item) => run(deleteTask(item))} onSave={patchTask} onCreate={createTask} onUpdateStatus={(id, status: Status) => { const item = tasks.find((candidate) => candidate.id === id); if (item) run(patchTask(item, { status })); }} />)}</BoardColumn>)}</div> : page === 'tags' ? (selectedTag ? <div className="space-y-6">{taggedSections.map((section) => <section key={section.id} aria-label={section.name}><h2 className="mb-3 text-sm font-semibold">{section.name} · {section.items.length}</h2><TaskList {...listProps} tasks={section.items} /></section>)}{!taggedSections.length && <p className="py-12 text-center text-sm text-muted-foreground">{t('shell.noTasks')}</p>}</div> : <p className="py-12 text-center text-sm text-muted-foreground">{t('shell.selectTagHint')}</p>) : taskList}
    </>}
  </div>;
  const content = route === 'personal' ? <PersonalPage scope={scope??temporaryPersonalScope} mobile={!isDesktop} openNavigation={openNavigation}/> : page === 'plan' ? <PlanPage {...planProps} /> : page === 'focus' ? <FocusPage presentation={focusOrigin ? 'expanded' : 'direct'} onExpand={expandFocus} onShrink={shrinkFocus} onClose={() => setFocusOpen(false)} /> : page === 'stats' ? <StatsPage onOpenTopic={selectTopic} /> : page === 'learning' ? <LearningMapPage onAskAssistant={askLearningAssistant} /> : page === 'connections' ? <ConnectionsPage topics={topics} archivedTopics={archivedQuery.data ?? []} /> : page === 'proposals' ? <ProposalsPage /> : page === 'knowledge' ? <KnowledgePage topics={topics} archivedTopics={archivedQuery.data ?? []} topicId={knowledgeTopicExplicit ? (knowledgeTopicId ?? '') : selectedTopicId} topicExplicit={knowledgeTopicExplicit} topicsReady={topicsQuery.isSuccess && archivedQuery.isSuccess} section={knowledgeSection ?? 'brief'} onLocate={openKnowledge} onOpenSettings={() => openSettings('model')} /> : page === 'skills' ? <SkillsPage /> : page === 'library' ? <LibraryPage topics={topics} selectedTopicId={selectedTopicId} onOpenTask={openLinkedTask} /> : page === 'runs' ? <RunsPage mobileDrawer={mobileDrawer} /> : page === 'worktrees' ? <WorktreesPage /> : page === 'reviews' ? <ReviewsPage topics={topics} /> : taskPage ? taskContent : page === 'topics' ? <TopicListPage topics={topics} topicsLoading={topicsQuery.isLoading} selectedTopicId={selectedTopicId} onSelectTopic={selectTopic} onNewTopic={newTopic} onEditTopic={setTopicForm} onOpenSettings={() => navigateSafely('settings')} onOpenInbox={() => navigateSafely('inbox')} /> : page === 'archived' ? <div className="workspace-page p-5 sm:p-7"><h1 className="mb-5 text-2xl font-semibold">{t('nav.archived')}</h1><div className="workspace-sheet workspace-rows">{!(archivedQuery.data ?? []).length && <p className="text-sm text-muted-foreground">{t('shell.noArchivedLists')}</p>}{(archivedQuery.data ?? []).map((topic) => <Surface as="article" tone="row" key={topic.id} className="flex flex-wrap items-center gap-3 rounded-xl p-4"><Button variant="row" size="bare" className="flex-1 text-left font-medium" onClick={() => selectTopic(topic.id)}>{topic.name}</Button><Button variant="outline" onClick={() => run(actions.write(`/api/topics/${topic.id}/restore`, 'POST', undefined, [topic.id], t('shell.listRestored')))}>{t('shell.restoreList')}</Button><DropdownMenu modal={false}><DropdownMenuTrigger asChild><Button variant="ghost" size="icon" aria-label={t('shell.archivedListActions', { name: topic.name })} title={t('shell.archivedListActions', { name: topic.name })}><Ellipsis /></Button></DropdownMenuTrigger><DropdownMenuContent align="end"><DropdownMenuItem onSelect={() => run((async () => { if (await confirm({ title: t('confirm.moveTasksOut'), description: t('confirm.moveTasksDescription', { name: topic.name }), confirm: t('confirm.moveTasks') })) await actions.write(`/api/topics/${topic.id}/move-tasks-to-inbox`, 'POST', undefined, [topic.id], t('shell.tasksMovedToInbox')); })())}>{t('shell.moveTasksToInbox')}</DropdownMenuItem></DropdownMenuContent></DropdownMenu></Surface>)}</div></div> : <MorePage route={route} onNavigate={navigateSafely} onOpenHarness={openHarnessSafely} />;

  const showChat = route !== 'personal' && (chatOpen || route === 'chat');
  const focusSide = route !== 'personal' && focusOpen && isDesktop && !isFocusPage && !isAssistantPage;
  const chatAccessory = showChat && !workspaceView && !isAssistantPage;
  const focusAccessory = focusSide && !workspaceView && !chatAccessory;
  const taskRail = route !== 'personal' && Boolean(taskId) && !workspaceView && !isAssistantPage && !sourceView && !focusAccessory;
  const resizableTaskRail = isDesktop && page === 'plan' && taskRail;
  // The same desktop work rail also hosts the standalone assistant. It gets the same
  // shell separator and keyboard behaviour, with its own preference key.
  const resizableAssistantRail = isDesktop && chatAccessory && !taskRail;
  const resizableWorkRail = resizableTaskRail || resizableAssistantRail;
  const planRailResize = isDesktop && page === 'plan' && (taskRail || chatAccessory);
  // 手机上助手也住在底部抽屉里：主页面打开是独立的助手抽屉，任务抽屉里是它的页签，弹层里是弹层自己的抽屉。
  const chatSheet = !isDesktop && showChat && !isAssistantPage;
  const chatPanel = <ChatPanel chat={chat} identityId={assistantIdentity} onSwitchIdentity={switchAssistantIdentity} presentation={isAssistantPage ? assistantOrigin ? 'expanded' : 'direct' : 'side'} onExpand={expandAssistant} onShrink={shrinkAssistant} mobile={!isDesktop} showClose={!taskRail} sheetDrag={chatSheet} onReturnToLearning={page === 'learning' ? () => setChatOpen(false) : assistantOrigin?.route === 'learning' ? shrinkAssistant : undefined} onClose={() => setChatOpen(false)} onOpenNavigation={openNavigation} />;
  const focusPageVisible = isFocusPage && (isDesktop || !showChat);
  // 关闭动作要过未保存校验（prepareLeave），是异步的；等待期间抽屉可能已经切到别的任务。
  // 一次关闭只对发起它的那个任务生效，不能把后来打开的任务一起关掉。
  const closeTaskSession = (initiated: string) => () => {
    if (taskIdRef.current && taskIdRef.current !== initiated) return;
    setDetailDirty(false);
    setTaskId('');
  };
  const taskIdRef = useRef(taskId);
  taskIdRef.current = taskId;
  useMobileNavigationGesture(!isDesktop, {
    available: () => !drawerSide,
    // Mount synchronously so the drawer is already under the finger for the next touchmove.
    start: () => { navigationMotion.beginDrag(); flushSync(() => setDrawerSide('left')); },
    move: x => navigationMotion.drag(x),
    end: (velocity, cancelled) => navigationMotion.release(velocity, cancelled),
  }, {
    available: target => !drawerSide && !!contextRegion.current?.contains(target),
    start: () => { contextMotion.beginDrag(); flushSync(() => setDrawerSide('right')); },
    move: x => contextMotion.drag(x),
    end: (velocity, cancelled) => contextMotion.release(velocity, cancelled),
  });
  // 手机上从助手（侧边面板或独立页）进入设置/回收站/变更历史弹窗时收起助手，否则弹窗里只见助手、内容被隐藏；
  // 从弹窗内放大到独立页后收缩返回是延续，不算进入。
  useLayoutEffect(() => {
    const shown = Boolean(workspaceView) && !isAssistantPage;
    if (shown && !workspaceModalShownRef.current && !isDesktop && showChat && !assistantResumedRef.current) setChatOpen(false);
    assistantResumedRef.current = false;
    workspaceModalShownRef.current = shown;
  });
  useEffect(() => {
    if (!taskIdRef.current) return;
    detailRef.current?.requestTransition(closeTaskSession(taskIdRef.current));
  }, [page]);
  // 右下角“未同步”列表打开任务。
  const openUnsynced = useRef((id: string) => {});
  openUnsynced.current = (id: string) => {
    if (isAssistantPage) { setAssistantOrigin(null); navigate(previousMain.current); setChatOpen(isDesktop); }
    openTask(id);
  };
  useEffect(() => {
    const handler = (event: Event) => {
      const id = (event as CustomEvent<{ taskId: string }>).detail?.taskId;
      if (id) openUnsynced.current(id);
    };
    window.addEventListener('dovun-open-task', handler);
    return () => window.removeEventListener('dovun-open-task', handler);
  }, []);
  // 推送点击：冷开窗口读地址里的编排号，已开窗口读 Service Worker 留下的目标。
  // 只由服务端生成的同源路径可进入，解析后仍走正常登录与任务权限。
  useEffect(() => {
    let alive = true;
    const consume = () => {
      const raw = consumePendingPushOpen();
      if (!raw) return;
      void openOrchestrationFromPush(raw).then((opened) => {
        if (!opened && alive) navigate('runs');
      }).catch(() => { if (alive) navigate('runs'); });
    };
    const onPush = () => consume();
    window.addEventListener(PUSH_OPEN_MESSAGE, onPush);
    consume();
    return () => { alive = false; window.removeEventListener(PUSH_OPEN_MESSAGE, onPush); };
  }, [navigate]);
  // 手机任务详情与 AI 助手共用底部抽屉：先露出 3/4，背后的页面与滚动位置不动；抽屉跟手拉到全屏或收回。
  const mobileAssistantSheet = !isDesktop && chatAccessory;
  const mobileSheet = !isDesktop && taskRail;
  const mobileSheetActive = mobileSheet || mobileAssistantSheet;
  const [sheetMotion] = useState(() => new TaskSheetMotion());
  const [sheetSnap, setSheetSnap] = useState<TaskSheetSnap>('half');
  // 入场升起只在聊天真正从关到开时重放；弹层与抽屉之间换宿主不算新出场，不重新升起。
  // 用确定性的状态转换清位，不等 animationend——弹层卸载会把未播完的入场直接砍掉，事件不会来。
  const [sheetEntrance, setSheetEntrance] = useState(false);
  const chatOpenPrevRef = useRef(false);
  const workspacePrevRef = useRef(false);
  useLayoutEffect(() => {
    if (chatOpen && !chatOpenPrevRef.current) setSheetEntrance(true);
    else if (!chatOpen && chatOpenPrevRef.current) setSheetEntrance(false);
    else if (!workspaceView && workspacePrevRef.current && chatOpen) setSheetEntrance(false);
    chatOpenPrevRef.current = chatOpen;
    workspacePrevRef.current = Boolean(workspaceView);
  }, [chatOpen, workspaceView]);
  const railRef = useRef<HTMLElement>(null);
  const mobileSheetRef = useRef(false);
  mobileSheetRef.current = mobileSheetActive;
  // 下拉关闭的归属在手势开始时记录：松手后的收起动画和未保存校验都比点击慢，
  // 到 onRequestClose 时当前任务可能已经换人。
  const sheetDragTaskRef = useRef('');
  const closeTaskRail = () => transitionFromDetail(() => {
    closeTaskSession(taskIdRef.current)();
    setChatOpen(false);
  });
  sheetMotion.onSnap = setSheetSnap;
  sheetMotion.onDragStart = () => { sheetDragTaskRef.current = taskIdRef.current; };
  sheetMotion.onRequestClose = () => {
    if (mobileAssistantSheet) { setChatOpen(false); return; }
    transitionFromDetail(() => {
      closeTaskSession(sheetDragTaskRef.current || taskIdRef.current)();
      setChatOpen(false);
    });
  };
  useLayoutEffect(() => {
    if (!mobileSheetActive) return;
    // 每次抽屉会话开始（打开或切换任务）都重置手势归属；上一次手势的关闭
    // 已经带着当时的任务 id，切走后即使异步完成也只会被关守拦下。
    sheetDragTaskRef.current = '';
    // 关闭后焦点回到打开抽屉的那一行或那个按钮。
    const opener = document.activeElement instanceof HTMLElement && !railRef.current?.contains(document.activeElement) ? document.activeElement : null;
    sheetMotion.attach(railRef.current);
    setSheetSnap('half');
    return () => {
      // 切到另一个任务时同样走这里：取消上一个抽屉仍在进行的收起，把抽屉恢复到可视档位。
      sheetMotion.attach(null);
      setSheetSnap('half');
      if (mobileSheetRef.current) return;
      const active = document.activeElement;
      if (opener?.isConnected && (!active || active === document.body)) opener.focus({ preventScroll: true });
    };
  }, [mobileSheetActive, taskId, sheetMotion]);
  const detailPane = taskId ? <TaskDetailPane key={taskId} ref={detailRef} id={taskId} fallback={tasks.find((task) => task.id === taskId)} tags={tags} topics={topics} readonly={archived} showClose={!taskRail} presentation={isDesktop || taskRail ? 'panel' : showChat ? 'retained' : 'modal'} panelSlot={detailSlot} onSave={patchTask} onClose={closeTaskSession(taskId)} onDirtyChange={setDetailDirty} onToggleTask={toggleTask} onCreateTask={createTask} onOpenTask={openTask} menu={detailMenu} /> : null;
  const hasAccessory = !isAssistantPage && (showChat || focusSide || taskRail);

  return <FocusProvider>
    <div data-assistant-open={showChat || mobileHarnessDetail || undefined} className="app-backdrop h-dvh overflow-hidden bg-background p-0">
      <div className={cn('app-frame dovun-workspace relative h-full overflow-hidden', isDesktop ? 'grid' : 'flex flex-col')} data-work-rail-resize={resizableWorkRail || undefined} data-plan-task-resize={planRailResize || undefined} style={isDesktop ? { gridTemplateColumns: hasAccessory ? 'var(--dovun-nav-width) minmax(0, 1fr) var(--dovun-task-rail-width, var(--dovun-work-width))' : 'var(--dovun-nav-width) minmax(0, 1fr)', gridTemplateRows: 'minmax(0, 1fr)' } : undefined}>
        {isDesktop ? <Sidebar compact={!wide} key="sidebar" route={route} page={isAssistantPage ? 'chat' : page} topics={topics} topicsLoading={topicsQuery.isLoading} selectedTopicId={selectedTopicId} onNavigate={navigateSafely} onOpenHarness={openHarnessSafely} harnessActive={route === 'runs' && routeQuery.tab === 'sessions'} onOpenAssistant={openContextAssistant} assistantOpen={showChat} onSelectTopic={selectTopic} onEditTopic={setTopicForm} onNewTopic={newTopic} /> : <div key="sidebar" className="hidden" />}
        {!isDesktop && route !== 'personal' && !isAssistantPage && !workspaceView && !(showChat && !isAssistantPage) && !taskRail && !mobileHarnessDetail && !(page === 'learning' && routeQuery.session) && <Button variant="ghost" size="icon" className="mobile-global-nav" onClick={openNavigation} aria-label={t('shell.mainNav')}><PanelLeft className="size-4" /></Button>}
        {!isDesktop && route !== 'personal' && !isAssistantPage && !showChat && !taskRail && !workspaceView && !mobileHarnessDetail && !(page === 'learning' && routeQuery.session) && <Button variant="ghost" size="icon" className="mobile-global-assistant" onClick={openContextAssistant} aria-label={t('shell.openAssistant')}><Sparkles className="size-4" /></Button>}
        <main ref={mainRef} key="main" data-page={page} inert={(mobileSheetActive && sheetSnap === 'full') || undefined} data-under-sheet={mobileSheetActive || undefined} className={cn('app-main dovun-main glass-scrollbar min-h-0 min-w-0 flex-1 overflow-y-auto bg-[var(--glass-bg-strong)]', (sourceView || isAssistantPage) && 'hidden')} style={isDesktop ? { gridColumn: 2, gridRow: 1 } : undefined}>{content}</main>
        {sourceView && <section className={cn('min-h-0 overflow-auto p-5', (isAssistantPage || (!isDesktop && showChat)) && 'hidden')} style={isDesktop ? { gridColumn: 2, gridRow: 1 } : undefined} aria-label={t('shell.sourceText')}><BackButton label={t('shell.backToPage')} onClick={() => setSourceView(null)} /><h2 className="my-3 text-lg font-semibold">{sourceView.title}</h2><BodyText text={sourceView.content} /></section>}
        <aside id="dovun-work-rail" ref={railRef} className={cn('dovun-work-rail', !isDesktop && (taskRail ? 'dovun-mobile-task-rail dovun-mobile-sheet' : chatAccessory ? 'dovun-mobile-sheet' : 'contents'), isDesktop && !hasAccessory && 'hidden')} data-sheet-snap={mobileSheetActive ? sheetSnap : undefined} data-tabbed={taskRail || undefined} data-chat={chatAccessory || undefined} data-task={Boolean(taskId) || undefined} data-entrance={mobileSheetActive && (taskRail || sheetEntrance) ? '' : undefined} aria-label={t('shell.workspace')} style={isDesktop ? { gridColumn: 3, gridRow: 1 } : undefined}>
          {resizableWorkRail && <WorkRailResizeHandle railId="dovun-work-rail" kind={resizableTaskRail ? 'task' : 'assistant'} />}
          {/* 手柄归外层抽屉所有：任务页签、AI 页签和独立助手抽屉全程同一个手柄，页签栏只负责切页签并可拖动。 */}
          {mobileSheetActive && <SheetGrip snap={sheetSnap} onToggle={() => sheetMotion.moveTo(sheetSnap === 'full' ? 'half' : 'full')} />}
          {taskRail && <WorkRailTabs active={chatAccessory ? 'assistant' : 'task'} hasDraft={Boolean(chat.input.trim())} onSelect={tab => { setFocusOpen(false); setChatOpen(tab === 'assistant'); }} onClose={closeTaskRail} sheetDrag={mobileSheet} />}
          <div ref={setDetailSlot} id="work-rail-panel-task" role={taskRail ? 'tabpanel' : undefined} aria-labelledby={taskRail ? 'work-rail-tab-task' : undefined} className={cn('dovun-task-slot min-h-0 min-w-0 overflow-hidden', (isDesktop || taskRail) && taskId && !sourceView && !isAssistantPage && !focusAccessory && !chatAccessory ? '' : 'hidden')} />
          <div key="accessory" ref={setAssistantSlot} id="work-rail-panel-assistant" role={taskRail ? 'tabpanel' : undefined} aria-labelledby={taskRail ? 'work-rail-tab-assistant' : undefined} className={cn('accessory-pane dovun-chat-slot min-h-0 min-w-0 flex-1 overflow-hidden', chatAccessory ? '' : 'hidden')} />
          {focusAccessory && <div className="accessory-pane h-full min-h-0 min-w-0 overflow-hidden"><FocusPage presentation="side" onExpand={expandFocus} onShrink={shrinkFocus} onClose={() => setFocusOpen(false)} /></div>}
        </aside>
        <div ref={setAssistantPageSlot} data-testid="assistant-page" className={cn('min-h-0 min-w-0 flex-1 overflow-hidden', !isAssistantPage && 'hidden')} style={isDesktop ? { gridColumn: '2 / -1', gridRow: 1 } : undefined} />
      </div>
    </div>
    {createPortal(chatPanel, assistantHost)}
    {drawerSide === 'left' && !isDesktop && <MobileNavigationDrawer title={t('shell.mainNav')} motion={navigationMotion}><Button variant="ghost" size="icon-sm" className="assistant-navigation-close" aria-label={t('shell.backToPage')} onClick={closeNavigation}><X /></Button><Sidebar mobile route={route} page={page} topics={topics} topicsLoading={topicsQuery.isLoading} selectedTopicId={selectedTopicId} onNavigate={view => { closeNavigation(); navigateSafely(view); }} onOpenHarness={target => { closeNavigation(); openHarnessSafely(target); }} harnessActive={route === 'runs' && routeQuery.tab === 'sessions'} onOpenAssistant={() => { closeNavigation(); openContextAssistant(); }} assistantOpen onSelectTopic={id => { closeNavigation(); selectTopic(id); }} onEditTopic={topic => { closeNavigation(); setTopicForm(topic); }} onNewTopic={() => { closeNavigation(); newTopic(); }} /></MobileNavigationDrawer>}
    <UploadQueue />
    <SkillEditorHost />
    {!(focusAccessory || focusPageVisible) && <FocusChip />}
    {workspaceView && <WorkspaceModal suspended={isAssistantPage} assistantOpen={showChat} assistantSlot={workspaceAssistantSlotRef} onOpenAssistant={openChat} onCloseAssistant={() => setChatOpen(false)} assistantEntrance={sheetEntrance} view={workspaceView} mobile={!isDesktop} detailTitle={settingsCategory ? t(`settings:layout.categories.${settingsCategory}.title`) : null} onBack={() => openSettings(null)} onViewChange={navigateSafely} onClose={() => navigateSafely(previousMain.current)} settings={<SettingsView category={settingsCategory} mobile={!isDesktop} onCategoryChange={(category) => openSettings(category)} onNavigate={navigateSafely} />} changes={<ChangesPage />} trash={<TrashPage tasks={trashQuery.data ?? []} loading={trashQuery.isLoading} error={trashQuery.error ? trashQuery.error.message : null} onRetry={() => { void trashQuery.refetch(); }} onRestore={(task) => run(actions.write(`/api/trash/tasks/${task.id}/restore`, 'POST', undefined, [task.id, ...(task.parentId ? [task.parentId] : []), ...(task.children ?? (trashQuery.data ?? []).filter((child) => child.parentId === task.id)).map((child) => child.id)], t('shell.taskRestored')))} onPermanentDelete={(task) => run(permanentDelete(task))} />} />}
    {detailPane}
    {topicForm && <TopicModal form={topicForm} onChange={setTopicForm} onClose={() => { if (!actions.pending) setTopicForm(null); }} onSave={() => run(saveTopic())} onDelete={() => run(archiveTopic(topicForm))} busy={actions.pending} />}
    {prompt && <ActionDialog prompt={prompt} onResolve={(value) => { prompt.resolve(value); setPrompt(null); }} />}
  </FocusProvider>;
}
