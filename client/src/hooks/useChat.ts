import { runEventOrder, replayAfterSnapshot } from '@/lib/run-event-order.js';
import { canApplyContextStats, estimateSubmittedContext, sendContextWindow, type ContextUsage } from '@/lib/context-usage.js';
import { readMessageBlocks } from '@/lib/message-blocks.js';
import { contextLabel, attachmentError, appendAssistantPrompt, type ChatAttachment, type ChatContextV3 } from '@/lib/assistant-context.js';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type SetStateAction } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { applyApprovalEvent, applyMessageEvent, pairToolMessages, parseExternalParts, replyIncompleteMarker, toolPreview, userRejectedError, type Approval, type ChatMessage, type SseEvent, type ToolActivityStatus, type ToolResult } from '../chat.js';

type ApprovalLookup = {
  status?: string;
  envelope?: {
    outcome?: Approval['appOutcome'] | null;
    supersededByApprovalId?: string | null;
  } | null;
};
import { ApiError, api as networkApi, parseApproval, streamChat as networkStreamChat, type ApprovalResponse, type Settings, type View } from '../lib/api.js';
import { buildChatContext } from '../lib/chat-context.js';
import type { TaskFilters } from '../components/tasks/TaskFilterBar.js';
import { useLibrarySnapshot } from '../components/library/store.js';
import { invalidateTodo } from './useTodo.js';
import { EditorRuntime, useEditorRuntime } from '../lib/task-editor-runtime.js';
import { createChatStorage, type ChatComposerSnapshot } from '../lib/chat-storage.js';
import { readCurrentTopic, writeCurrentTopic } from '../lib/learning-topic.js';
import { HISTORY_PAGE_SIZE, applyOlderPage, applyWindow, conversationChangeRelevant, emptyHistory, loadedRows, mergeApprovals, newRows, pageToolPartners, type ConversationHistory, type HistoryView } from '../lib/conversation-history.js';
import { modelSelectionProblem, savedModelSelection, type AssistantIdentity, type ModelSelectionProblem } from '../lib/model-selection.js';

export type { HistoryView };
const idleHistory: HistoryView = { hasOlder: false, loading: false, error: '' };

/** A stored row as the thread reads it, before tool pairing. */
function storedRow(message: ChatMessage): ChatMessage {
  return { id: message.id, runId: message.runId, citationSources: message.citationSources, role: message.role, content: message.content, status: message.status, toolCalls: message.toolCalls, toolCallId: message.toolCallId, parts: parseExternalParts(message.partsJson), context: message.context, sources: message.sources, reasoning: message.reasoning, blocks: readMessageBlocks(message.blocksJson), ...(message.failure ? { failure: message.failure } : {}), ...(message.pairedOutside ? { pairedOutside: true } : {}) };
}

export type { View };

type UseChatOptions = {
  pageContext?: ChatContextV3;
  selectedTopicId: string;
  taskId?: string;
  view: View;
  identityId?: string;
  onIdentityResolved?: (identityId: 'work' | 'study') => void;
  filters?: TaskFilters;
  sort?: string;
  includeArchived?: boolean;
  today?: string;
  /** Ask the server for the pre-send context estimate only while the composer can be seen. */
  contextPreviewEnabled?: boolean;
  historyEnabled?: boolean;
  onError: (message: string) => void;
};

export function useChat({ pageContext, selectedTopicId, taskId = '', view, identityId, onIdentityResolved, filters, sort, includeArchived = false, today = '', contextPreviewEnabled = true, historyEnabled = true, onError }: UseChatOptions) {
  const { t } = useTranslation('chat');
  const tRef = useRef(t);
  tRef.current = t;
  const queryClient = useQueryClient();
  const editorRuntime=useEditorRuntime();
  const [chatStorage]=useState(()=>createChatStorage(editorRuntime?.scopeKey));
  const [restoredComposer]=useState(()=>chatStorage.readComposer(identityId==='study'?'study':'work'));
  const [draftStorageFailed,setDraftStorageFailed]=useState(restoredComposer.unavailable);
  const composerWarning=useRef(false);
  const instanceScope=useRef(editorRuntime?.scopeKey);
  const alive=useRef(true);
  useEffect(()=>{alive.current=true;return()=>{alive.current=false;};},[]);
  const scopeCurrent=()=>alive.current&&Boolean(instanceScope.current)&&EditorRuntime.current()?.scopeKey===instanceScope.current;
  const api=async<T=any>(path:string,init?:RequestInit):Promise<T>=>{if(!scopeCurrent())throw new Error(tRef.current('errors.workspaceChanged'));const result=await networkApi<T>(path,init);if(!scopeCurrent())throw new Error(tRef.current('errors.workspaceChanged'));return result;};
  const streamChat:typeof networkStreamChat=async(body,onEvent,options)=>{if(!scopeCurrent())throw new Error(tRef.current('errors.workspaceChanged'));await networkStreamChat(body,event=>{if(scopeCurrent())onEvent(event);},{onAccepted:()=>{if(scopeCurrent())options?.onAccepted?.();}});if(!scopeCurrent())throw new Error(tRef.current('errors.workspaceChanged'));};
  const onErrorRef = useRef(onError);
  const newConversationRef = useRef('');
  onErrorRef.current = message=>{if(scopeCurrent())onError(message);};
  const [input, setInputState] = useState(restoredComposer.snapshot?.input??'');
  // Failure paths must read the live draft (not the send-time closure) to decide restore-vs-keep,
  // so the exposed setter keeps this ref in sync for both string and functional updates.
  const inputRef = useRef(restoredComposer.snapshot?.input??'');
  const setInput = ((action: SetStateAction<string>) => {
    inputRef.current = typeof action === 'function' ? (action as (current: string) => string)(inputRef.current) : action;
    return setInputState(action);
  }) as typeof setInputState;
  // The server saves the explicit model/subscription choice per assistant identity. `null` only
  // survives for an old recovered draft that still requires a fresh choice.
  const settingsQuery = useQuery<Settings>({ queryKey: ['settings'], queryFn: () => api('/api/settings') });
  const initialSelectionIdentity: AssistantIdentity = identityId === 'study' ? 'study' : 'work';
  const restoredNeedsModelChoice = Boolean(restoredComposer.snapshot?.refusedRequest?.needsModelChoice);
  const [selectionEdits, setSelectionEdits] = useState<Partial<Record<AssistantIdentity, string | null>>>(() =>
    restoredNeedsModelChoice ? { [initialSelectionIdentity]: null } : {});
  const [selectionSaving, setSelectionSaving] = useState<Partial<Record<AssistantIdentity, boolean>>>({});
  const [selectionErrors, setSelectionErrors] = useState<Partial<Record<AssistantIdentity, string>>>({});
  const selectionRequestSeq = useRef<Partial<Record<AssistantIdentity, number>>>({});
  const [sendSeq, setSendSeq] = useState(0);
  const [conversationId, setConversationId] = useState<string>(() => restoredComposer.snapshot?.conversationId ?? chatStorage.get('conversationId') ?? '');
  // The topic this study conversation is bound to (server-owned). A new conversation starts on the current topic.
  const [conversationTopic, setConversationTopic] = useState('');
  const topicSelectionGeneration = useRef(0);
  const identityIdRef = useRef(identityId ?? 'work');
  identityIdRef.current = identityId ?? 'work';
  const onIdentityResolvedRef = useRef(onIdentityResolved);
  onIdentityResolvedRef.current = onIdentityResolved;
  const adoptIdentity = (resolved: 'work' | 'study' | undefined) => {
    if (!resolved) return;
    identityIdRef.current = resolved;
    onIdentityResolvedRef.current?.(resolved);
  };
  const currentIdentity = (): AssistantIdentity => identityIdRef.current === 'study' ? 'study' : 'work';
  const selectionFor = (identity: AssistantIdentity): string | null =>
    Object.prototype.hasOwnProperty.call(selectionEdits, identity) ? selectionEdits[identity]! : savedModelSelection(settingsQuery.data, identity);
  const subscriptionProfileId = selectionFor(currentIdentity());
  const currentSelectionError = selectionErrors[currentIdentity()] ?? '';
  const currentSelectionSaving = Boolean(selectionSaving[currentIdentity()]);
  const currentSelectionProblem = modelSelectionProblem(settingsQuery.data, currentIdentity(), subscriptionProfileId, {
    loading: settingsQuery.isLoading,
    failed: settingsQuery.isError,
  });
  const modelSelectionBlocked = currentSelectionProblem !== '' || currentSelectionSaving || Boolean(currentSelectionError);
  const selectionProblemMessage = (problem: ModelSelectionProblem, error = '') => {
    if (error) return error;
    switch (problem) {
      case 'loading': return tRef.current('settings:modelSettings.selectionLoading');
      case 'load-failed': return tRef.current('settings:modelSettings.selectionLoadFailed');
      case 'needs-choice': return tRef.current('settings:modelSettings.reselectModel');
      case 'missing-profile': return tRef.current('settings:modelSettings.selectionMissingHint');
      default: return '';
    }
  };
  const setSubscriptionProfileId = async (next: string): Promise<boolean> => {
    const identity = currentIdentity();
    const seq = (selectionRequestSeq.current[identity] ?? 0) + 1;
    selectionRequestSeq.current[identity] = seq;
    setSelectionEdits(current => ({ ...current, [identity]: next }));
    setSelectionErrors(current => { const copy = { ...current }; delete copy[identity]; return copy; });
    setSelectionSaving(current => ({ ...current, [identity]: true }));
    try {
      const data = await api<Settings>(`/api/settings/model-selection/${identity}`, {
        method: 'PUT',
        body: JSON.stringify(next ? { source: 'kimi-code', profileId: next } : { source: 'api' }),
      });
      if (selectionRequestSeq.current[identity] === seq) {
        queryClient.setQueryData<Settings>(['settings'], current => current ? { ...current, ...data } : data);
        // The server record is authoritative; dropping the local edit also picks up changes from another device.
        setSelectionEdits(current => {
          const copy = { ...current };
          delete copy[identity];
          return copy;
        });
      }
      return true;
    } catch (reason) {
      if (selectionRequestSeq.current[identity] === seq) {
        // Keep the next send blocked: never fall back to another model when the explicit choice was not saved.
        setSelectionEdits(current => ({ ...current, [identity]: null }));
        const message = reason instanceof Error ? reason.message : tRef.current('settings:modelSettings.selectionSaveFailed');
        setSelectionErrors(current => ({ ...current, [identity]: message }));
        onErrorRef.current(message);
      }
      return false;
    } finally {
      if (selectionRequestSeq.current[identity] === seq) setSelectionSaving(current => ({ ...current, [identity]: false }));
    }
  };
  // A saved server choice supersedes an old local "needs model choice" flag, but only once.
  const restoredChoiceResolved = useRef(false);
  useEffect(() => {
    if (!restoredNeedsModelChoice || restoredChoiceResolved.current || !settingsQuery.data) return;
    const saved = savedModelSelection(settingsQuery.data, initialSelectionIdentity);
    if (!saved) return;
    restoredChoiceResolved.current = true;
    setSelectionEdits(current => current[initialSelectionIdentity] === null ? { ...current, [initialSelectionIdentity]: saved } : current);
  }, [settingsQuery.data, initialSelectionIdentity, restoredNeedsModelChoice]);
  const [contextStats, setContextStats] = useState<ContextUsage | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [approvals, setApprovals] = useState<Approval[]>([]);
  // Paging state of the open conversation. Only the latest turns load first; older pages load on demand.
  const historyRef = useRef<ConversationHistory>(emptyHistory());
  const [historyView, setHistoryView] = useState<HistoryView>(idleHistory);
  const olderRequest = useRef<object | null>(null);
  const resetHistory = (id = '', saved?: ConversationHistory) => {
    historyRef.current = saved ?? emptyHistory(id); olderRequest.current = null;
    setHistoryView({ ...idleHistory, hasOlder: historyRef.current.hasOlder });
  };
  const [busy, setBusy] = useState(false);
  const activeRunId = useRef('');
  const pendingRequestKey = useRef(chatStorage.get('pendingRequestKey') || '');
  const pendingRequestBody = useRef(chatStorage.get('pendingRequestBody') || '');
  const clearPendingRequest = () => {
    pendingRequestKey.current = ''; pendingRequestBody.current = '';
    chatStorage.remove('pendingRequestKey'); chatStorage.remove('pendingRequestBody');
  };
  const [stopping, setStopping] = useState(false);
  const [interrupted, setInterrupted] = useState(Boolean(restoredComposer.snapshot?.refusedRequest));
  const [executingApprovalId, setExecutingApprovalId] = useState('');
  const [decisionPhase, setDecisionPhase] = useState<'' | 'approve' | 'reject'>('');
  const [unknownApprovalIds, setUnknownApprovalIds] = useState<string[]>([]);
  const [unresolvedApprovalIds, setUnresolvedApprovalIds] = useState<string[]>([]);
  const [pausedRun, setPausedRun] = useState<{ id: string; reason: string } | null>(null);
  const [referencedApproval, setReferencedApproval] = useState<{ id: string; title: string } | null>(restoredComposer.snapshot?.referencedApproval??null);
  const refusedRequest = useRef<ChatComposerSnapshot['refusedRequest']>(restoredComposer.snapshot?.refusedRequest??null);
  const library = useLibrarySnapshot();
  const [pinnedContext, setPinnedContext] = useState<ChatContextV3 | null>(restoredComposer.snapshot?.pinnedContext??null);
  const [attachments, setAttachments] = useState<ChatAttachment[]>(restoredComposer.snapshot?.attachments??[]);
  const activeContext = pinnedContext ?? pageContext;
  const contextCleared = pinnedContext?.mode === 'cleared';
  const context = activeContext ? { ...activeContext, label: contextLabel(activeContext.label), mode: contextCleared ? 'cleared' as const : pinnedContext ? 'pinned' as const : 'follow' as const, attachments } : undefined;
  const contextRef = useRef(context);
  contextRef.current = context;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const addAttachment = (item: ChatAttachment) => {
    const next = [...attachmentsRef.current, item];
    const error = attachmentError(next);
    if (error) { onErrorRef.current(error); return false; }
    attachmentsRef.current = next;
    setAttachments(next);
    return true;
  };
  useEffect(() => {
    const handle = (event: Event) => {
      const detail = (event as CustomEvent<{ attachment?: ChatAttachment; prompt?: string }>).detail;
      if (detail?.attachment && !addAttachment(detail.attachment)) return;
      if (detail?.prompt) setInput(current => appendAssistantPrompt(current, detail.prompt!));
    };
    window.addEventListener('dovun-open-assistant', handle);
    return () => window.removeEventListener('dovun-open-assistant', handle);
  }, []);
  const approvalsRef = useRef(approvals);
  const conversationRef = useRef(conversationId);
  // 会话级联网搜索开关：状态存服务端（跟随同步），新会话未创建时先记本地待写。
  const [webSearchEnabled, setWebSearchEnabledState] = useState(restoredComposer.snapshot?.webSearchEnabled??false);
  const webSearchEnabledRef = useRef(restoredComposer.snapshot?.webSearchEnabled??false);
  const webSearchPendingRef = useRef(restoredComposer.snapshot?.webSearchPending??false);
  const setWebSearchEnabled = (enabled: boolean) => { webSearchEnabledRef.current = enabled; setWebSearchEnabledState(enabled); };
  const persistWebSearch = async (enabled: boolean, id: string) => {
    await api<{ id: string; webSearchEnabled: boolean }>(`/api/conversations/${id}`, { method: 'PATCH', body: JSON.stringify({ webSearchEnabled: enabled }) });
  };
  const setWebSearch = async (enabled: boolean) => {
    setWebSearchEnabled(enabled);
    const id = conversationRef.current;
    if (!scopeCurrent())return;
    if (!id) { webSearchPendingRef.current = true; return; }
    try { await persistWebSearch(enabled, id); } catch (reason) { if(conversationRef.current!==id||!scopeCurrent())return;setWebSearchEnabled(!enabled); onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.webSearchToggleFailed')); }
  };
  useEffect(() => {
    if (!conversationId || !webSearchPendingRef.current) return;
    webSearchPendingRef.current = false;
    void persistWebSearch(webSearchEnabledRef.current, conversationId).catch((reason) => onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.webSearchToggleFailed')));
  }, [conversationId]);
  const busyRef = useRef(busy);
  const mutatingRef = useRef(false);
  const loadGeneration = useRef(0);
  const seenEvents = useRef(new Map<string, SseEvent>());
  const snapshotWatermarks = useRef<Record<string, number>>({});
  const repairingRuns = useRef(new Set<string>());
  const bufferedGapRuns = useRef(new Set<string>());
  approvalsRef.current = approvals;
  conversationRef.current = conversationId;
  busyRef.current = busy;
  type IdentitySnapshot={conversationId:string;input:string;attachments:ChatAttachment[];pinnedContext:ChatContextV3|null;referencedApproval:typeof referencedApproval;webSearchEnabled:boolean;webSearchPending:boolean;messages:ChatMessage[];approvals:Approval[];contextStats:ContextUsage|null;pausedRun:typeof pausedRun;interrupted:boolean;activeRunId:string;refusedRequest:typeof refusedRequest.current;history?:ConversationHistory};
  const identitySnapshots=useRef(new Map<string,IdentitySnapshot>());
  const composerSnapshot=():ChatComposerSnapshot=>({schemaVersion:1,conversationId:conversationRef.current,input:inputRef.current,attachments:attachmentsRef.current,pinnedContext,referencedApproval,webSearchEnabled:webSearchEnabledRef.current,webSearchPending:webSearchPendingRef.current,refusedRequest:refusedRequest.current});
  const persistComposer=(identity:string,snapshot:ChatComposerSnapshot)=>{try{chatStorage.writeComposer(identity==='study'?'study':'work',snapshot);setDraftStorageFailed(false);composerWarning.current=false;return true;}catch{setDraftStorageFailed(true);if(!composerWarning.current){composerWarning.current=true;onErrorRef.current(tRef.current('errors.draftStorageFailed'));}return false;}};
  useLayoutEffect(()=>{if(scopeCurrent())persistComposer(identityIdRef.current,composerSnapshot());},[input,attachments,pinnedContext,referencedApproval,conversationId,webSearchEnabled,interrupted,identityId]);
  useEffect(()=>{if(restoredComposer.incomplete)onErrorRef.current(tRef.current('errors.draftReferencesIncomplete'));},[restoredComposer]);
  const snapshotScope=useRef(editorRuntime?.scopeKey);
  useEffect(()=>{if(snapshotScope.current!==editorRuntime?.scopeKey){identitySnapshots.current.clear();snapshotScope.current=editorRuntime?.scopeKey;}},[editorRuntime?.scopeKey]);
  const switchingBlocked=busy||stopping||Boolean(executingApprovalId)||Boolean(pendingRequestKey.current)||unknownApprovalIds.length>0||unresolvedApprovalIds.length>0;
  const switchIdentity=(next:'work'|'study',selectedConversationId?:string)=>{
    if(!scopeCurrent())return false;
    if(next===identityIdRef.current)return true;
    if(busyRef.current||mutatingRef.current||stopping||pendingRequestKey.current||unknownApprovalIds.length||unresolvedApprovalIds.length){onErrorRef.current(tRef.current('errors.retryBeforeSwitch'));return false;}
    if(!persistComposer(identityIdRef.current,composerSnapshot()))return false;
    topicSelectionGeneration.current++;
    if(snapshotScope.current!==editorRuntime?.scopeKey){identitySnapshots.current.clear();snapshotScope.current=editorRuntime?.scopeKey;}
    identitySnapshots.current.set(identityIdRef.current,{conversationId:conversationRef.current,input:inputRef.current,attachments:structuredClone(attachmentsRef.current),pinnedContext,referencedApproval,webSearchEnabled:webSearchEnabledRef.current,webSearchPending:webSearchPendingRef.current,messages,approvals,contextStats,pausedRun,interrupted,activeRunId:activeRunId.current,refusedRequest:refusedRequest.current,history:historyRef.current});
    const cached=identitySnapshots.current.get(next);
    const stored=cached?null:chatStorage.readComposer(next);
    if(stored?.unavailable){setDraftStorageFailed(true);onErrorRef.current(tRef.current('errors.draftStorageFailed'));return false;}
    if(stored?.incomplete)onErrorRef.current(tRef.current('errors.draftReferencesIncomplete'));
    const saved=cached??(stored?.snapshot?{...stored.snapshot,messages:[],approvals:[],contextStats:null,pausedRun:null,interrupted:Boolean(stored.snapshot.refusedRequest),activeRunId:''}:undefined);
    const nextConversationId=selectedConversationId??saved?.conversationId??'';
    try{if(nextConversationId)chatStorage.set('conversationId',nextConversationId);else chatStorage.remove('conversationId');chatStorage.set('assistantIdentity',next);}catch{setDraftStorageFailed(true);onErrorRef.current(tRef.current('errors.draftStorageFailed'));return false;}
    // Restore synchronously. A following askAssistant event appends to this identity's
    // composer and cannot be erased later by an asynchronous history response.
    loadGeneration.current++;newConversationRef.current='';seenEvents.current.clear();snapshotWatermarks.current={};
    if (saved?.refusedRequest?.needsModelChoice && !savedModelSelection(settingsQuery.data, next)) {
      setSelectionEdits(current => Object.prototype.hasOwnProperty.call(current, next) ? current : { ...current, [next]: null });
    }
    conversationRef.current=nextConversationId;setConversationId(conversationRef.current);
    setInput(saved?.input??'');attachmentsRef.current=saved?.attachments??[];setAttachments(attachmentsRef.current);setPinnedContext(saved?.pinnedContext??null);setReferencedApproval(saved?.referencedApproval??null);
    // Each identity keeps its own loaded pages; another conversation's rows never carry over.
    resetHistory(nextConversationId,saved?.history?.conversationId===nextConversationId?saved.history:undefined);
    setMessages(saved?.messages??[]);setApprovals(saved?.approvals??[]);setContextStats(saved?.contextStats??null);setPausedRun(saved?.pausedRun??null);setInterrupted(saved?.interrupted??false);activeRunId.current=saved?.activeRunId??'';refusedRequest.current=saved?.refusedRequest??null;
    setUnknownApprovalIds([]);setUnresolvedApprovalIds([]);setExecutingApprovalId('');setDecisionPhase('');setWebSearchEnabled(saved?.webSearchEnabled??false);webSearchPendingRef.current=saved?.webSearchPending??false;
    adoptIdentity(next);return true;
  };
  const switchIdentityRef=useRef(switchIdentity);
  switchIdentityRef.current=switchIdentity;

  const invalidate = () => {
    void invalidateTodo(queryClient);
    void queryClient.invalidateQueries({ queryKey: ['proposals'] });
    // 审批可能改到学习域；地图页未挂载时这里是无害的空失效。
    void queryClient.invalidateQueries({ queryKey: ['learning-maps'] });
    void queryClient.invalidateQueries({ queryKey: ['learning-map'] });
    void queryClient.invalidateQueries({ queryKey: ['learning-briefing'] });
  };

  const resumableReason = (reason: string | null | undefined) => Boolean(reason && ['new_user_message', 'interrupted', 'round_limit'].includes(reason));
  const reloadConversation = async (id = conversationRef.current, force = false) => {
    if (!id) return;
    if (!force && busyRef.current) return;
    if (!force && (mutatingRef.current || newConversationRef.current === id)) return;
    const generation = ++loadGeneration.current;
    try {
      // Only the latest turns. Once a window start is known it is kept, so pages
      // already read above it stay contiguous and are not fetched again.
      const kept = historyRef.current.conversationId === id ? historyRef.current.windowCursor : null;
      const snapshot = await api<{ identityId?: 'work' | 'study'; webSearchEnabled?: boolean; learningMapId?: string | null; contextStats?: ContextUsage | null; messages: ChatMessage[]; approvals: Array<Parameters<typeof parseApproval>[0]>; watermarks: Record<string, number>; activeRun: { id: string; state: string; pauseReason?: string | null } | null; history?: { startCursor: string | null; hasOlder: boolean; reset?: boolean } }>(`/api/conversations/${id}/snapshot?limit=${HISTORY_PAGE_SIZE}${kept ? `&from=${encodeURIComponent(kept)}` : ''}`);
      const active = snapshot.activeRun;
      if (generation !== loadGeneration.current || conversationRef.current !== id) return;
      if (!force && busyRef.current) return;
      // Server-owned history can resolve another identity (for example an old
      // approval link). It must use the same isolated composer restoration as
      // the identity menu, never relabel the current draft in place.
      if(snapshot.identityId&&snapshot.identityId!==identityIdRef.current&&!switchIdentityRef.current(snapshot.identityId,id))return;
      const paging = applyWindow(historyRef.current, id, snapshot.messages.map(storedRow), snapshot.history);
      historyRef.current = paging;
      setHistoryView(view => ({ ...view, hasOlder: paging.hasOlder }));
      setWebSearchEnabled(snapshot.webSearchEnabled ?? false);
      webSearchPendingRef.current = false;
      setConversationTopic(snapshot.learningMapId ?? '');
      if ((snapshot.identityId ?? identityIdRef.current) === 'study') writeCurrentTopic(instanceScope.current, snapshot.learningMapId ?? '');
      snapshotWatermarks.current = snapshot.watermarks;
      activeRunId.current = active?.id ?? '';
      if (!busyRef.current) {
        if (active?.state === 'paused' && resumableReason(active.pauseReason)) setPausedRun({ id: active.id, reason: active.pauseReason! });
        else setPausedRun(null);
      }
      // Pair over every loaded row so a tool result stored after its turn still lands on its reply.
      let nextApprovals = mergeApprovals(snapshot.approvals.map(parseApproval), paging.olderApprovals);
      let restored = pairToolMessages(loadedRows(paging), nextApprovals);
      const replayed = replayAfterSnapshot([...seenEvents.current.values()].filter(event => event.conversationId === id), snapshot.watermarks);
      for (const runId of Object.keys(snapshot.watermarks)) {
        if (replayed.gaps.has(runId)) bufferedGapRuns.current.add(runId); else bufferedGapRuns.current.delete(runId);
      }
      for (const runId of replayed.gaps) bufferedGapRuns.current.add(runId);
      for (const event of replayed.events) if (event.conversationId === id && event.runId && (event.seq ?? 0) > (snapshot.watermarks[event.runId] ?? 0)) { restored = applyMessageEvent(restored, event); nextApprovals = applyApprovalEvent(nextApprovals, event); }
      let restoredStats = snapshot.contextStats ?? null;
      for (const event of replayed.events) if (event.conversationId === id && event.runId && (event.seq ?? 0) > (snapshot.watermarks[event.runId] ?? 0) && event.contextStats) restoredStats = event.contextStats;
      updateContextStats(restoredStats);
      if (replayed.gaps.size && restored.length) restored = restored.map((message, index) => index === 0 ? { ...message, needsSnapshot: true } : message);
      setMessages(restored);
      for (const [key, event] of seenEvents.current) if (event.runId && (event.seq ?? 0) <= (snapshot.watermarks[event.runId] ?? 0)) seenEvents.current.delete(key);
      setApprovals(nextApprovals);
      if (!busyRef.current && active && ['queued', 'running'].includes(active.state)) {
        setBusy(true); busyRef.current = true;
        void trackRun(active.id, snapshot.watermarks[active.id] ?? 0).catch((reason) => { setInterrupted(true); onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.restoreFailed')); }).finally(() => { setBusy(false); });
      }
      setUnknownApprovalIds((current) => current.filter((approvalId) => {
        const item = nextApprovals.find((approval) => approval.approvalId === approvalId);
        return Boolean(item && item.status === 'pending' && !item.outcome && !item.supersededByApprovalId);
      }));
    } catch (reason) {
      if (generation !== loadGeneration.current) return;
      if (reason instanceof ApiError && reason.status === 404) {
        chatStorage.remove('conversationId');
        resetHistory();
        setConversationId('');
        setContextStats(null); setMessages([]);
        setApprovals([]);
        setWebSearchEnabled(false);
        webSearchPendingRef.current = false;
        return;
      }
      // A window start the server no longer accepts: read the latest turns afresh.
      if (reason instanceof ApiError && reason.code === 'INVALID_CURSOR' && historyRef.current.windowCursor) {
        resetHistory(id);
        return reloadConversation(id, true);
      }
      onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.loadConversationFailed'));
    }
  };

  useEffect(() => {
    if (!conversationId || !historyEnabled) return;
    chatStorage.set('conversationId', conversationId);
    if (newConversationRef.current === conversationId) {
      newConversationRef.current = '';
      return;
    }
    void reloadConversation(conversationId, true);
  }, [conversationId, historyEnabled]);

  useEffect(() => {
    if (!historyEnabled) return;
    const refresh = () => { if (document.visibilityState === 'visible') void reloadConversation(); };
    const onFocus = () => { void reloadConversation(); };
    const events = new EventSource('/api/v1/events', { withCredentials: true });
    // A burst of related changes becomes one window read. Changes to tasks,
    // orchestration, library and other conversations do not re-read history.
    let timer: number | undefined;
    const schedule = () => { if (timer === undefined) timer = window.setTimeout(() => { timer = undefined; void reloadConversation(); }, 300); };
    const changed = (message: MessageEvent) => { if (conversationChangeRelevant(message.data, { conversationId: conversationRef.current, approvals: approvalsRef.current })) schedule(); };
    events.onmessage = schedule;
    events.addEventListener('change', changed);
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      events.close();
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [historyEnabled]);

  useEffect(() => {
    const onAdjust = async (event: Event) => {
      const detail = (event as CustomEvent<{ approvalId?: string; conversationId?: string | null; title?: string }>).detail;
      if (!detail?.approvalId) return;
      if (detail.conversationId && detail.conversationId !== conversationRef.current && (busyRef.current || mutatingRef.current || pendingRequestKey.current)) { onErrorRef.current(tRef.current('errors.finishBeforeAdjust')); return; }
      if (detail.conversationId && detail.conversationId !== conversationRef.current) {
        const previousId = conversationRef.current;
        try {
          // Only the identity is needed here; the smallest window avoids reading the whole history.
          const snapshot = await api<{ identityId?: 'work' | 'study' }>(`/api/conversations/${detail.conversationId}/snapshot?limit=1`);
          if (conversationRef.current !== previousId || busyRef.current || mutatingRef.current || pendingRequestKey.current) return;
          if(snapshot.identityId&&snapshot.identityId!==identityIdRef.current&&!switchIdentityRef.current(snapshot.identityId,detail.conversationId))return;
          loadGeneration.current++;
          conversationRef.current = detail.conversationId;
          setConversationId(detail.conversationId);
        } catch (reason) {
          onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.loadConversationFailed'));
          return;
        }
      }
      setReferencedApproval({ id: detail.approvalId, title: detail.title || tRef.current('review.proposal') });
    };
    window.addEventListener('dovun-adjust-approval', onAdjust);
    return () => window.removeEventListener('dovun-adjust-approval', onAdjust);
  }, []);

  /** Reads the page just above the oldest loaded row and prepends it. Live replies, approvals and the window stay as they are. */
  const loadOlder = async () => {
    const id = conversationRef.current, paging = historyRef.current;
    const cursor = paging.olderCursor ?? paging.windowCursor;
    if (!scopeCurrent() || !id || paging.conversationId !== id || !paging.hasOlder || !cursor || olderRequest.current) return false;
    const request = {}; olderRequest.current = request;
    setHistoryView(view => ({ ...view, loading: true, error: '' }));
    const current = () => olderRequest.current === request && conversationRef.current === id && historyRef.current.conversationId === id && (historyRef.current.olderCursor ?? historyRef.current.windowCursor) === cursor;
    try {
      const page = await api<{ messages: ChatMessage[]; approvals: Array<Parameters<typeof parseApproval>[0]>; startCursor: string | null; hasOlder: boolean }>(`/api/conversations/${id}/history?before=${encodeURIComponent(cursor)}&limit=${HISTORY_PAGE_SIZE}`);
      if (!current()) return false;
      const before = historyRef.current;
      const pageRows = newRows(page.messages.map(storedRow), loadedRows(before));
      const pageApprovals = page.approvals.map(parseApproval);
      const next = applyOlderPage(before, cursor, pageRows, pageApprovals, page);
      historyRef.current = next;
      // Pair the page with tool rows stored later for its replies; those rows were hidden until now.
      const visible = pairToolMessages([...pageRows, ...pageToolPartners(loadedRows(before))], mergeApprovals(approvalsRef.current, pageApprovals));
      setApprovals(existing => mergeApprovals(existing, pageApprovals));
      setMessages(existing => [...newRows(visible, existing), ...existing]);
      setHistoryView({ hasOlder: next.hasOlder, loading: false, error: '' });
      // The thread holds its scroll anchor until the list grows; report an empty page so it lets go.
      return visible.length > 0;
    } catch (reason) {
      if (current()) setHistoryView(view => ({ ...view, loading: false, error: reason instanceof Error ? reason.message : tRef.current('errors.loadConversationFailed') }));
      return false;
    } finally { if (olderRequest.current === request) olderRequest.current = null; }
  };

  const settleTool = (tool: NonNullable<ChatMessage['tools']>[number], status: ToolActivityStatus, result?: ToolResult) => ({
    ...tool,
    status,
    preview: toolPreview(tool.name, tool.arguments, result, status),
    ...(result?.data !== undefined ? { result: result.data } : {}),
    ...(status === 'error' ? { error: result?.error || tRef.current('toolPreview.runFailed') } : {}),
    ...(status === 'rejected' ? { error: userRejectedError } : {}),
  });
  const keptApproval = (approvalId: string, response?: ApprovalResponse) => {
    const current = approvalsRef.current.find((item) => item.approvalId === approvalId);
    return Boolean(current && (current.resultState === 'batch' || current.resultState === 'app_changes' || current.preview || current.appReview)) || Boolean(response?.assistantMessageId);
  };
  const decisionBody = (approvalId: string) => {
    const current = approvalsRef.current.find((item) => item.approvalId === approvalId);
    if (current?.resultState !== 'app_changes' || !current.previewHash || current.proposalRevision === undefined) return {};
    return { expectedProposalRevision: current.proposalRevision, previewHash: current.previewHash };
  };
  const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));
  const reconcile = async (approvalId: string) => {
    setUnknownApprovalIds((current) => current.includes(approvalId) ? current : [...current, approvalId]);
    const delays = [1000, 2000, 4000, 8000, 15000, 30000];
    for (const delay of delays) {
      await sleep(delay);
      try {
        const body = await api<{ approval?: ApprovalLookup; status?: string; envelope?: ApprovalLookup['envelope'] }>(`/api/agent/approvals/${approvalId}`);
        const view = body.approval ?? { status: body.status, envelope: body.envelope ?? null };
        const outcome = view.envelope?.outcome ?? null;
        const settled = Boolean(view.status && view.status !== 'pending' && view.status !== 'approved') || Boolean(outcome);
        if (settled) {
          setApprovals((current) => current.map((item) => item.approvalId === approvalId ? {
            ...item,
            ...(view.status ? { status: view.status } : {}),
            ...(outcome ? { appOutcome: outcome } : {}),
            ...(view.envelope?.supersededByApprovalId ? { supersededByApprovalId: view.envelope.supersededByApprovalId } : {}),
          } : item));
          setUnknownApprovalIds((current) => current.filter((id) => id !== approvalId));
          setUnresolvedApprovalIds((current) => current.filter((id) => id !== approvalId));
          if (!busyRef.current) await reloadConversation(conversationRef.current, true);
          return;
        }
      } catch { /* Keep checking. A lost response is not a failed write. */ }
    }
    setUnresolvedApprovalIds((current) => current.includes(approvalId) ? current : [...current, approvalId]);
  };
  const finishMutation = (approvalId: string) => {
    mutatingRef.current = false;
    setExecutingApprovalId((current) => current === approvalId ? '' : current);
    setDecisionPhase('');
  };
  const approve = useMutation<ApprovalResponse, Error, string>({
    mutationFn: (approvalId: string) => api(`/api/agent/approvals/${approvalId}/approve`, { method: 'POST', body: JSON.stringify(decisionBody(approvalId)) }),
    onMutate: (approvalId) => { mutatingRef.current = true; setExecutingApprovalId(approvalId); setDecisionPhase('approve'); setUnknownApprovalIds((current) => current.filter((id) => id !== approvalId)); setUnresolvedApprovalIds((current) => current.filter((id) => id !== approvalId)); },
    onSuccess: (response, approvalId) => {
      if (keptApproval(approvalId, response)) {
        const runId = response.resumed && response.run?.id ? response.run.id : '';
        void (async () => {
          if (runId) { busyRef.current = true; setBusy(true); }
          try {
            await reloadConversation(conversationRef.current, true);
          } finally {
            finishMutation(approvalId);
            invalidate();
          }
          if (!runId) return;
          setInterrupted(false);
          busyRef.current = true;
          setBusy(true);
          try {
            await trackRun(runId, 0);
          } catch (reason) {
            onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.cannotContinue'));
          } finally {
            try { await reloadConversation(conversationRef.current, true); } catch { /* reloadConversation already reports a read failure. */ }
            busyRef.current = false;
            setBusy(false);
          }
        })();
        return;
      }
      finishMutation(approvalId);
      setApprovals((current) => current.filter((item) => item.approvalId !== approvalId));
      invalidate();
      setMessages((current) => {
        const status: ToolActivityStatus = response.result?.success === false ? 'error' : 'done';
        const next: ChatMessage[] = current.map((message) => ({ ...message, tools: message.tools?.map((tool) => tool.approvalId === approvalId ? settleTool(tool, status, response.result) : tool) }));
        if (response.assistantMessage) next.push({ role: 'assistant', content: response.assistantMessage, status: 'completed' });
        return next;
      });
      if (response.summaryError) onErrorRef.current(response.summaryError);
    },
    onError: (error: Error, approvalId) => {
      if (keptApproval(approvalId)) {
        finishMutation(approvalId);
        void reconcile(approvalId);
        return;
      }
      finishMutation(approvalId);
      onErrorRef.current(error.message);
    },
  });
  const reject = useMutation<ApprovalResponse, Error, string>({
    mutationFn: (approvalId: string) => api(`/api/agent/approvals/${approvalId}/reject`, { method: 'POST', body: JSON.stringify(decisionBody(approvalId)) }),
    onMutate: (approvalId) => { mutatingRef.current = true; setExecutingApprovalId(approvalId); setDecisionPhase('reject'); setUnknownApprovalIds((current) => current.filter((id) => id !== approvalId)); },
    onSuccess: (response, approvalId) => {
      if (keptApproval(approvalId, response)) {
        void reloadConversation(conversationRef.current, true).finally(() => { finishMutation(approvalId); invalidate(); });
        return;
      }
      finishMutation(approvalId);
      setApprovals((current) => current.filter((item) => item.approvalId !== approvalId));
      setMessages((current) => current.map((message) => ({ ...message, tools: message.tools?.map((tool) => tool.approvalId === approvalId ? settleTool(tool, 'rejected', { success: false, error: userRejectedError }) : tool) })));
    },
    onError: (error: Error, approvalId) => {
      if (keptApproval(approvalId)) {
        finishMutation(approvalId);
        void reconcile(approvalId);
        return;
      }
      finishMutation(approvalId);
      onErrorRef.current(error.message);
    },
  });

  const buildRequestContext = (reference: typeof referencedApproval) => {
    const requestContext = structuredClone(contextRef.current ?? buildChatContext({ page: view, topicId: selectedTopicId, taskId, materialId: view === 'library' ? library.preview?.materialId ?? null : null, filters, sort, includeArchived, today }));
    requestContext.referencedApprovalId = reference?.id ?? null;
    return requestContext;
  };
  // Pre-send estimate of the next request (draft + history + tools). Read-only on the server;
  // debounced while typing and refreshed after each run so it reflects the next send.
  // Only requested while the assistant is visible; a superseded request is aborted.
  const [draftPreview, setDraftPreview] = useState<{ scope: string; key: string; stats: ContextUsage } | null>(null);
  const [submittedPreview, setSubmittedPreview] = useState<ContextUsage | null>(null);
  const submittedStatsOwner = useRef<{ requestKey: string; runId: string } | null>(null);
  const updateContextStats = (stats: ContextUsage | null, requestKey?: string) => {
    if (!stats) { if (!submittedStatsOwner.current) setContextStats(null); return; }
    if (canApplyContextStats(stats, submittedStatsOwner.current, requestKey)) setContextStats(stats);
  };
  const previewSeq = useRef(0);
  // Keyed on the newest message so loading older pages does not re-estimate the next send.
  const tail = messages.length ? messages[messages.length - 1] : undefined;
  const previewKey = JSON.stringify([subscriptionProfileId, input, conversationId, identityId, webSearchEnabled, referencedApproval?.id ?? null, tail?.id ? `${tail.id}:${tail.status ?? ''}` : messages.length, context ?? null]);
  const previewScope = JSON.stringify([editorRuntime?.scopeKey, identityId, conversationId, subscriptionProfileId]);
  const contextPreview = busy ? submittedPreview : draftPreview?.scope === previewScope ? draftPreview.stats : null;
  useEffect(() => {
    const seq = ++previewSeq.current;
    // Stop draft previews while sending; the submitted estimate is kept separately.
    if (busy || !contextPreviewEnabled || modelSelectionBlocked) { setDraftPreview(null); return; }
    const controller = new AbortController();
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      expiry = setTimeout(() => controller.abort(), 15_000);
      const body = { subscriptionProfileId: subscriptionProfileId || undefined, conversationId: conversationRef.current || undefined, identityId: identityIdRef.current, message: inputRef.current, learningMapId: identityIdRef.current === 'study' && !conversationRef.current ? readCurrentTopic(instanceScope.current) || undefined : undefined, webSearchEnabled: webSearchEnabledRef.current, context: buildRequestContext(referencedApproval) };
      api<ContextUsage>('/api/chat/context-preview', { method: 'POST', body: JSON.stringify(body), signal: controller.signal })
        .then((stats) => { if (!controller.signal.aborted && seq === previewSeq.current) setDraftPreview({ scope: previewScope, key: previewKey, stats }); })
        .catch(() => { if (seq === previewSeq.current) setDraftPreview(null); })
        .finally(() => clearTimeout(expiry));
    }, 500);
    return () => { clearTimeout(timer); clearTimeout(expiry); controller.abort(); };
  }, [busy, contextPreviewEnabled, previewKey, previewScope, modelSelectionBlocked]);

  const send = async (event: FormEvent) => {
    topicSelectionGeneration.current++;
    event.preventDefault();
    const message = input.trim();
    const reference = referencedApproval;
    if (!scopeCurrent() || !message || busyRef.current || mutatingRef.current) return;
    if (pendingRequestKey.current) { setInterrupted(true); onErrorRef.current(tRef.current('errors.pendingRequest')); return; }
    const selectionProblem = modelSelectionProblem(settingsQuery.data, currentIdentity(), subscriptionProfileId, {
      loading: settingsQuery.isLoading,
      failed: settingsQuery.isError,
    });
    if (selectionProblem || currentSelectionSaving || currentSelectionError) {
      onErrorRef.current(selectionProblemMessage(selectionProblem, currentSelectionError));
      return;
    }
    const requestKey = crypto.randomUUID();
    const requestContext = buildRequestContext(reference);
    const startingTopic = !conversationRef.current && identityIdRef.current === 'study' ? readCurrentTopic(instanceScope.current) : '';
    const requestBody = { subscriptionProfileId: subscriptionProfileId || undefined, conversationId: conversationRef.current || undefined, identityId: identityIdRef.current, message, requestKey, context: requestContext, ...(startingTopic ? { learningMapId: startingTopic } : {}) };
    // Store the exact body before sending. Replays must retain both the key and its original context.
    const storedBody = JSON.stringify(requestBody);
    try {
      chatStorage.set('pendingRequestBody', storedBody); chatStorage.set('pendingRequestKey', requestKey);
    } catch {
      // Do not start an untraceable request when the browser cannot save its recovery data.
      try { chatStorage.remove('pendingRequestBody'); chatStorage.remove('pendingRequestKey'); } catch { /* Storage may be unavailable entirely. */ }
      onErrorRef.current(tRef.current('errors.saveSendStateFailed'));
      return;
    }
    refusedRequest.current = null;
    pendingRequestBody.current = storedBody; pendingRequestKey.current = requestKey;
    // Keep a matching estimate, or immediately account for the input and loaded messages without claiming unknown context.
    const matchingPreview = contextPreviewEnabled && draftPreview?.scope === previewScope && draftPreview.key === previewKey ? draftPreview.stats : null;
    const settings = queryClient.getQueryData<Settings>(['settings']);
    // A non-work identity may be server-configured with another model that never inherits the global
    // window, so only a server-recorded window for this exact identity+subscription scope may back
    // the rough estimate; without one the ring shows tokens instead of inventing a percentage.
    const scopedPreviewWindow = !subscriptionProfileId && draftPreview?.scope === previewScope ? draftPreview.stats.contextWindow ?? null : null;
    const currentContextWindow = sendContextWindow({ subscriptionProfileId, identityId: identityIdRef.current, settings, cachedWindow: scopedPreviewWindow });
    submittedStatsOwner.current = { requestKey, runId: '' };
    setSubmittedPreview(contextPreviewEnabled ? matchingPreview ?? estimateSubmittedContext(message, messages, currentContextWindow) : null);
    setContextStats(null);
    activeRunId.current = ''; loadGeneration.current++; busyRef.current = true;
    onErrorRef.current(''); setInterrupted(false); setBusy(true); setPausedRun(null);
    setMessages((current) => [...current, { role: 'user', content: message, context: requestContext }]);
    // The draft is cleared exactly once, here. Later completion/recovery paths never compare by text,
    // so a draft retyped while waiting (even identical text) always survives.
    setInput('');
    setSendSeq((seq) => seq + 1);
    let accepted = false;
    let receivedDone = false;
    let receivedError = false;
    let preRunRejection:SseEvent|null=null;
    let runId = '';
    let lastSeq = 0;
    const consume = (serverEvent: SseEvent) => {
      if (serverEvent.runId) runId = serverEvent.runId;
      if(serverEvent.type==='error'&&!runId){receivedError=true;preRunRejection=serverEvent;return;}
      if (typeof serverEvent.seq === 'number') lastSeq = Math.max(lastSeq, serverEvent.seq);
      const applied = applyLiveEvent(serverEvent, requestKey);
      if (!applied) return;
      if (serverEvent.type === 'error') receivedError = true;
      if (serverEvent.type === 'done' || serverEvent.type === 'run_state' && (serverEvent.state === 'completed' || serverEvent.state === 'waiting_approval' || serverEvent.state === 'paused' || serverEvent.state === 'failed' || serverEvent.state === 'cancelled')) receivedDone = true;
    };
    try {
      await streamChat(requestBody, consume, { onAccepted: () => { accepted = true; } });
      if(preRunRejection&&!runId){accepted=false;const rejection=preRunRejection as SseEvent;throw new ApiError(rejection.message??tRef.current('errors.chatRequestFailed'),rejection.code,400);}
      if (!receivedDone && !receivedError && runId) await trackRun(runId, lastSeq, requestKey);
      if (!receivedDone && !receivedError && !runId) {
        const found = await findRequest(requestKey); adoptRequest(found); runId = found.id;
        await trackRun(runId, 0, requestKey);
      }
      clearPendingRequest();
      if (accepted && !receivedError) {
        const sentIds = new Set(requestContext.schemaVersion === 3 ? requestContext.attachments.map((item) => item.id) : []);
        setAttachments((current) => current.filter((item) => !sentIds.has(item.id)));
        setReferencedApproval((current) => current?.id === reference?.id ? null : current);
      }
    } catch (reason) {
      if(!scopeCurrent())return;
      let rejected = reason instanceof ApiError && Boolean(reason.status && reason.status >= 400 && reason.status < 500 && ![401, 429].includes(reason.status));
      if (rejected && !runId) clearPendingRequest();
      if (!rejected && !runId) {
        try { const found = await findRequest(requestKey); adoptRequest(found); runId = found.id; accepted = true; }
        catch (recoveryReason) {
          // An exact replay can be explicitly refused after the original transport failure.
          // findRequest clears its pending key only for a definitive refusal.
          if (!pendingRequestKey.current) { rejected = true; reason = recoveryReason; }
        }
      }
      if (runId) {
        try {
          await trackRun(runId, lastSeq, requestKey);
          await reloadConversation(conversationRef.current, true);
          clearPendingRequest();
          setInterrupted(false);
          const sentIds = new Set(requestContext.schemaVersion === 3 ? requestContext.attachments.map((item) => item.id) : []);
          setAttachments((current) => current.filter((item) => !sentIds.has(item.id)));
          setReferencedApproval((current) => current?.id === reference?.id ? null : current);
          return;
        } catch { /* Fall through to an explicit reconnect state, never resend. */ }
      }
      if (!accepted) {
        const popOptimistic = () => setMessages((current) => {
          const next = [...current];
          const last = next[next.length - 1];
          if (last?.role === 'user' && last.content === message && !last.id) next.pop();
          return next;
        });
        if (rejected) {
          refusedRequest.current = { message, context: requestContext, reference };
          // The server explicitly refused the request (pending state already cleared), so the
          // original is known-unsent: restore it for an immediate resend. With a newer draft
          // typed meanwhile, keep the optimistic message in the thread instead as the original's
          // recovery entry; retry only refills the input once that draft is cleared.
          if (!inputRef.current.trim()) { setInput(message); popOptimistic(); }
        } else {
          // Outcome unknown: the request may have reached the server. The retained pending key
          // replays idempotently via retry; never restore the text here (duplicate-send risk).
          popOptimistic();
        }
      }
      setInterrupted(true);
      onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.chatInterrupted'));
    }
    finally {
      if (accepted) await reloadConversation(conversationRef.current, true);
      if (submittedStatsOwner.current?.requestKey === requestKey) submittedStatsOwner.current = null;
      setSubmittedPreview(null); busyRef.current = false; setBusy(false);
    }
  };
  const resume = async () => {
    if (!pausedRun || busyRef.current) return;
    const runId = pausedRun.id;
    busyRef.current = true;
    setBusy(true);
    setInterrupted(false);
    try {
      const prior = await api<Array<{ seq: number }>>(`/api/agent/runs/${runId}/events?after=0`);
      const after = prior.reduce((max, item) => Math.max(max, item.seq), 0);
      await api(`/api/agent/runs/${runId}/resume`, { method: 'POST', body: '{}' });
      await trackRun(runId, after);
      await reloadConversation(conversationRef.current, true);
    } catch (reason) { onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.cannotContinue')); }
    finally { setBusy(false); }
  };
  const applyLiveEvent = (event: SseEvent, requestKey?: string) => {
    if(!scopeCurrent())return false;
    if (event.runId && requestKey && submittedStatsOwner.current?.requestKey === requestKey && !submittedStatsOwner.current.runId) submittedStatsOwner.current.runId = event.runId;
    if (event.conversationId && event.conversationId !== conversationRef.current) {
      if (!conversationRef.current) newConversationRef.current = event.conversationId;
      conversationRef.current = event.conversationId;
      setConversationId(event.conversationId);
      chatStorage.set('conversationId', event.conversationId);
    }
    if (event.runId) activeRunId.current = event.runId;
    if (event.runId && typeof event.seq === 'number') {
      const order = runEventOrder(event.runId, event.seq, snapshotWatermarks.current[event.runId] ?? 0, seenEvents.current);
      if (order === 'duplicate') return false;
      seenEvents.current.set(`${event.runId}:${event.seq}`, event);
      if (order === 'gap' || bufferedGapRuns.current.has(event.runId)) {
        bufferedGapRuns.current.add(event.runId);
        const id = event.conversationId ?? conversationRef.current;
        if (id && !repairingRuns.current.has(event.runId)) {
          const runId = event.runId; repairingRuns.current.add(runId);
          void reloadConversation(id, true).finally(() => repairingRuns.current.delete(runId));
        }
        return false;
      }
    }
    if (event.type === 'context_stats' && event.contextStats) updateContextStats(event.contextStats, requestKey);
    if (event.type === 'run_state' && event.state === 'paused' && event.pauseReason === 'user_stopped') {
      setMessages((current) => current.map((message) => ({ ...message, status: message.status === 'streaming' ? 'failed' : message.status, blocks: message.blocks?.map((block) => block.status === 'pending' ? { ...block, status: 'error', error: tRef.current('errors.stoppedIncomplete') } : block) })));
    }
    if (event.type === 'run_state' && event.state === 'paused' && event.runId && event.pauseReason) setPausedRun({ id: event.runId, reason: event.pauseReason });
    if (event.type === 'run_state' && (event.state === 'completed' || event.state === 'waiting_approval')) setPausedRun(null);

    setMessages((current) => applyMessageEvent(current, event));
    setApprovals((current) => applyApprovalEvent(current, event));
    if (event.type === 'error' && !event.message?.includes(replyIncompleteMarker)) onErrorRef.current(event.code ? tRef.current('errors.chatFailedWithCode', { message: event.message ?? tRef.current('errors.chatFailed'), code: event.code }) : (event.message ?? tRef.current('errors.chatFailed')));
    if (event.type === 'done') invalidate();
    return true;
  };
  const trackRun = async (runId: string, after: number, requestKey?: string) => {
    let lastSeq = after;
    const trackingConversation = conversationRef.current;
    const deadline = Date.now() + 100_000;
    while (Date.now() < deadline) {
      if (conversationRef.current !== trackingConversation) return;
      const events = await api<Array<{ seq: number; type: string; data: SseEvent }>>(`/api/agent/runs/${runId}/events?after=${lastSeq}`);
      if (conversationRef.current !== trackingConversation) return;
      for (const item of events) {
        lastSeq = Math.max(lastSeq, item.seq);
        applyLiveEvent({ ...item.data, type: item.data.type || item.type, runId, seq: item.seq }, requestKey);
      }
      if (conversationRef.current !== trackingConversation) return;
      const run = await api<{ state: string; pauseReason?: string | null; errorMessage?: string | null }>(`/api/agent/runs/${runId}`);
      if (conversationRef.current !== trackingConversation) return;
      if (run.state === 'paused') {
        setPausedRun(resumableReason(run.pauseReason) ? { id: runId, reason: run.pauseReason! } : null);
        await reloadConversation(conversationRef.current, true);
        return;
      }
      if (['completed', 'failed', 'cancelled', 'waiting_approval'].includes(run.state)) {
        setPausedRun(null);
        if (run.state === 'failed' && run.errorMessage) onErrorRef.current(run.errorMessage);
        await reloadConversation(conversationRef.current, true);
        return;
      }
      await sleep(400);
    }
    setInterrupted(true);
    throw new Error(tRef.current('errors.trackTimeout'));
  };
  const showRepreview = (body: { approvalId?: string; previewHash?: string; supersedesApprovalId?: string; approval?: { id: string; status: string; toolName: string; conversationId?: string | null; envelope?: unknown } }) => {
    const view = body.approval;
    const envelope = view?.envelope && typeof view.envelope === 'object' ? view.envelope as { assistantMessageId?: string; toolCallId?: string; review?: Approval['appReview']; proposalRevision?: number; outcome?: Approval['appOutcome']; supersededByApprovalId?: string | null } : undefined;
    const review = envelope?.review;
    if (!view?.id || !review?.previewHash) {
      void reloadConversation(conversationRef.current, true);
      return;
    }
    const next: Approval = {
      approvalId: view.id,
      toolName: view.toolName,
      arguments: {},
      status: view.status,
      ...(view.conversationId ? { conversationId: view.conversationId } : {}),
      ...(envelope?.assistantMessageId ? { assistantMessageId: envelope.assistantMessageId } : {}),
      ...(envelope?.toolCallId ? { toolCallId: envelope.toolCallId } : {}),
      resultState: 'app_changes',
      appReview: review,
      previewHash: review.previewHash,
      proposalRevision: envelope?.proposalRevision,
      summary: review.intent,
      ...(envelope?.outcome ? { appOutcome: envelope.outcome } : {}),
      ...(envelope?.supersededByApprovalId ? { supersededByApprovalId: envelope.supersededByApprovalId } : {}),
    };
    setApprovals((current) => [
      ...current.filter((item) => item.approvalId !== next.approvalId).map((item) => item.approvalId === body.supersedesApprovalId ? { ...item, status: 'rejected', supersededByApprovalId: next.approvalId } : item),
      next,
    ]);
    window.dispatchEvent(new CustomEvent('dovun-locate-approval', { detail: { approvalId: next.approvalId } }));
  };
  const stop = async () => {
    if (stopping) return;
    setStopping(true);
    try {
      const id = activeRunId.current || (conversationRef.current ? (await api<{ id: string } | null>(`/api/conversations/${conversationRef.current}/active-run`))?.id : '');
      if (!id) throw new Error(tRef.current('errors.stopTooEarly'));
      await api(`/api/agent/runs/${id}/stop`, { method: 'POST', body: '{}' });
      setMessages((current) => current.map((item) => item.status === 'streaming' ? { ...item, status: 'completed' as const } : item));
      setPausedRun(null);
      await reloadConversation(conversationRef.current, true);
    } catch (reason) { onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.stopFailed')); }
    finally { setStopping(false); }
  };
  const selectConversation = (id: string) => {
    if (busyRef.current || mutatingRef.current || id === conversationRef.current) return;
    if (pendingRequestKey.current) { onErrorRef.current(tRef.current('errors.retryBeforeSwitch')); return; }
    topicSelectionGeneration.current++;
    // Keep the current composer draft, explicit references and the identity's saved model selection.
    refusedRequest.current=null;
    activeRunId.current = '';
    loadGeneration.current++;
    newConversationRef.current = '';
    seenEvents.current.clear();
    resetHistory(id);
    setContextStats(null); setMessages([]); setApprovals([]); setPausedRun(null); setInterrupted(false);
    setReferencedApproval(null); setUnknownApprovalIds([]); setUnresolvedApprovalIds([]);
    setConversationId(id);
  };
  const pinContext = () => { if (pageContext) setPinnedContext(structuredClone(pageContext)); };
  const clearContext = () => {
    if (!pageContext) return;
    setPinnedContext({
      ...structuredClone(pageContext), page: 'chat', scope: { kind: 'all' }, label: '', section: null, mode: 'cleared',
      taskId: null, taskRevision: null, selectedTaskIds: [], taskFilter: null,
      materialId: null, materialRevision: null, materialVersionMode: 'latest', selectedMaterialIds: [], pageState: {}, attachments: [],
    });
    attachmentsRef.current = [];
    setAttachments([]);
  };
  const addMaterial = (id: string) => {
    const current = contextRef.current;
    if (!current) return;
    const base = current.mode === 'cleared' ? pageContext : current;
    if (!base) return;
    const ids = current.selectedMaterialIds.includes(id) ? current.selectedMaterialIds.filter((item) => item !== id) : [...current.selectedMaterialIds, id];
    if (ids.length > 100) { onErrorRef.current(tRef.current('errors.tooManyMaterials')); return; }
    setPinnedContext({ ...structuredClone(base), mode: 'pinned', selectedMaterialIds: ids });
  };
  useEffect(() => { if (historyEnabled && messages.some((message) => message.needsSnapshot)) void reloadConversation(conversationRef.current, true); }, [messages, historyEnabled]);
  const pendingRestoreStarted = useRef(false);
  useEffect(() => { if (historyEnabled && !pendingRestoreStarted.current && pendingRequestKey.current) { pendingRestoreStarted.current=true; setInterrupted(true); void retry(); } }, [historyEnabled]);
  const refreshApprovals = () => { void reloadConversation(conversationRef.current, true); };
  const findRequest = async (key: string) => {
    let body: Record<string, unknown> | null = null;
    try { body = JSON.parse(pendingRequestBody.current); } catch { /* A recorded server run can still be recovered. */ }
    for (let attempt = 0; attempt < 12; attempt++) {
      const found = await api<{ id: string; conversationId: string; message: string; attachmentIds: string[] } | null>(`/api/agent/requests/${encodeURIComponent(key)}`);
      if (found) return found;
      await sleep(500);
    }
    if (!body) throw new Error(tRef.current('errors.requestMissingLocally'));
    if (body.requestKey !== key || typeof body.message !== 'string' || !body.context || typeof body.context !== 'object') throw new Error(tRef.current('errors.requestIncomplete'));
    if (body.subscriptionProfileId) {
      clearPendingRequest();
      throw new Error(tRef.current('settings:modelSettings.resendSubscription'));
    }
    // A POST may never have reached the server. Its unique request key makes this exact replay idempotent.
    let runId = ''; let rejection = '';
    try {
      await streamChat(body, (event) => {
        if (event.runId) runId = event.runId;
        if (event.type === 'error') rejection = event.message || tRef.current('errors.chatRequestFailed');
        applyLiveEvent(event);
      });
    } catch (reason) {
      if (!runId && reason instanceof ApiError && reason.status && reason.status >= 400 && reason.status < 500 && ![401, 429].includes(reason.status)) clearPendingRequest();
      throw reason;
    }
    if (!runId && rejection) { clearPendingRequest(); throw new Error(rejection); }
    const found = await api<{ id: string; conversationId: string; message: string; attachmentIds: string[] } | null>(`/api/agent/requests/${encodeURIComponent(key)}`);
    if (found) return found;
    throw new Error(tRef.current('errors.requestUnconfirmed'));
  };
  const adoptRequest = (found: { id: string; conversationId: string }) => {
    if(!scopeCurrent())return;
    activeRunId.current = found.id;
    if (conversationRef.current !== found.conversationId) {
      loadGeneration.current++; conversationRef.current = found.conversationId;
      newConversationRef.current = found.conversationId; setConversationId(found.conversationId);
      chatStorage.set('conversationId', found.conversationId);
    }
  };
  const retry = async () => {
    if (busyRef.current || mutatingRef.current) return;
    if (pendingRequestKey.current) {
      const originalBody = pendingRequestBody.current;
      setBusy(true); busyRef.current = true; setInterrupted(false);
      try { const found = await findRequest(pendingRequestKey.current); adoptRequest(found); await reloadConversation(found.conversationId, true); await trackRun(found.id, snapshotWatermarks.current[found.id] ?? 0); clearPendingRequest(); setAttachments((current) => current.filter((item) => !found.attachmentIds.includes(item.id))); }
      catch (reason) {
        if (!pendingRequestKey.current) {
          // A later reconnect may also learn that the original never entered the run queue.
          try {
            const body = JSON.parse(originalBody);
            refusedRequest.current = { message: body.message, context: body.context, reference: referencedApproval };
            // An old unknown subscription request must not silently resend on the metered or another
            // saved model. If its exact subscription is no longer the saved choice, require a fresh pick.
            if (body.subscriptionProfileId && body.subscriptionProfileId !== savedModelSelection(settingsQuery.data, currentIdentity())) {
              const identity = currentIdentity();
              setSelectionEdits(current => ({ ...current, [identity]: null }));
            }
            if (!inputRef.current.trim()) setInput(body.message);
          } catch { /* Keep the explicit error if the saved request is malformed. */ }
        }
        setInterrupted(true); onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.restoreFailed'));
      }
      finally { busyRef.current = false; setBusy(false); }
      return;
    }
    if (refusedRequest.current) {
      // A newer draft includes its context and attachments: leave all of it untouched.
      if (inputRef.current.trim()) return;
      const refused = refusedRequest.current;
      setInput(refused.message);
      if (refused.context.schemaVersion === 3) {
        setPinnedContext(structuredClone(refused.context));
        setAttachments(structuredClone(refused.context.attachments));
      }
      setReferencedApproval(refused.reference);
      setMessages((current) => current.filter((item) => item.id || item.role !== 'user' || item.content !== refused.message));
      setInterrupted(false);
      return;
    }
    if (activeRunId.current && interrupted) {
      const id = activeRunId.current; setBusy(true); busyRef.current = true; setInterrupted(false);
      try { await reloadConversation(conversationRef.current, true); await trackRun(id, snapshotWatermarks.current[id] ?? 0); }
      catch (reason) { setInterrupted(true); onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.restoreFailed')); }
      finally { busyRef.current = false; setBusy(false); }
      return;
    }
    const last = [...messages].reverse().find((item) => item.role === 'user');
    if (last) { setInput((current) => current.trim() ? current : last.content); if (last.context?.schemaVersion === 3) { setPinnedContext(structuredClone(last.context)); setAttachments(structuredClone(last.context.attachments)); } setInterrupted(false); }
  };
  /** Study topics each keep their own conversation: open the latest one for the topic, or start a fresh one on it. */
  const selectTopic = async (mapId: string) => {
    if (!scopeCurrent() || identityIdRef.current !== 'study' || busyRef.current || mutatingRef.current || mapId === readCurrentTopic(instanceScope.current) && (!conversationRef.current || conversationTopic === mapId)) return;
    if (pendingRequestKey.current || unknownApprovalIds.length || unresolvedApprovalIds.length) { onErrorRef.current(tRef.current('errors.retryBeforeSwitch')); return; }
    const selection = ++topicSelectionGeneration.current;
    const previousConversation = conversationRef.current;
    try {
      const list = await api<{ items: Array<{ id: string }> }>(`/api/conversations?identityId=study&learningMapId=${encodeURIComponent(mapId)}`);
      if (selection !== topicSelectionGeneration.current || !scopeCurrent() || identityIdRef.current !== 'study' || conversationRef.current !== previousConversation || busyRef.current || mutatingRef.current || pendingRequestKey.current) return;
      writeCurrentTopic(instanceScope.current, mapId);
      const latest = list.items[0]?.id;
      if (latest) selectConversation(latest); else startNewRef.current();
    } catch (reason) { if (selection === topicSelectionGeneration.current && scopeCurrent() && identityIdRef.current === 'study') onErrorRef.current(reason instanceof Error ? reason.message : tRef.current('errors.loadConversationFailed')); }
  };
  const startNewRef = useRef<() => void>(() => undefined);
  const startNew = () => {
    if (busyRef.current || mutatingRef.current) return;
    if(pendingRequestKey.current||unknownApprovalIds.length||unresolvedApprovalIds.length){onErrorRef.current(tRef.current('errors.retryBeforeSwitch'));return;}
    activeRunId.current = '';
    refusedRequest.current = null;
    clearPendingRequest();
    loadGeneration.current++;
    topicSelectionGeneration.current++;
    chatStorage.remove('conversationId');
    newConversationRef.current = '';
    resetHistory();
    setConversationId('');
    setConversationTopic('');
    setContextStats(null); setMessages([]);
    setApprovals([]);
    setWebSearchEnabled(false);
    webSearchPendingRef.current = false;
    setExecutingApprovalId('');
    setUnknownApprovalIds([]);
    setInterrupted(false);
    setInput('');
    setPinnedContext(null);
    attachmentsRef.current = [];
    setAttachments([]);
    setReferencedApproval(null);
    setPausedRun(null);
  };

  startNewRef.current = startNew;
  return { subscriptionProfileId, setSubscriptionProfileId, modelSelectionProblem: currentSelectionProblem, modelSelectionError: currentSelectionError, modelSelectionSaving: currentSelectionSaving, modelSelectionBlocked, settingsLoading: settingsQuery.isLoading, settingsLoadFailed: settingsQuery.isError && !settingsQuery.data, draftStorageFailed, hasLegacyPending:chatStorage.hasLegacyPending(), legacyPendingMessage:chatStorage.legacyPending(), activeRunId: busy ? activeRunId.current : undefined, contextStats, contextPreview, stop, stopping, switchIdentity, switchingBlocked, selectConversation, addMaterial, context, pinned: Boolean(pinnedContext) && !contextCleared, contextCleared, pinContext, clearContext, attachments, removeAttachment: (id: string) => setAttachments((current) => current.filter((item) => item.id !== id)), conversationId, conversationTopic, selectTopic, selectedTopicId, messages, approvals, history: historyView, loadOlder, busy, interrupted, input, setInput, sendSeq, send, retry, startNew, resume, refreshApprovals, approve, reject, executingApprovalId, decisionPhase, unknownApprovalIds, unresolvedApprovalIds, pausedRun, referencedApproval, clearReference: () => setReferencedApproval(null), showRepreview, webSearchEnabled, setWebSearch };
}
