import { useCallback, useEffect, useRef, useState, type ComponentProps } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { BookOpen, Laptop, PanelLeft, Search } from 'lucide-react';
import { api, ApiError } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { ChatComposer } from '@/components/chat/ChatComposer.js';
import { ConversationShell } from '@/components/chat/ConversationShell.js';
import {
  ConversationMessage,
  ComposerToolsButton,
  ConversationSheet,
} from '@/components/chat/ConversationParts.js';
import { ConversationScroller } from '@/components/chat/ConversationScroller.js';
import { ApprovalCard } from '@/components/chat/ApprovalCard.js';
import { DecisionLayoutProvider } from '@/components/chat/decision-layout.js';
import { SourceLinks, SourcePreview } from '@/components/chat/SourceLinks.js';
import { CitationContext } from '@/components/chat/citation-context.js';
import { MarkdownView } from '@/components/shared/MarkdownView.js';
import { Surface } from '@/components/ui/surface.js';
import mark from '@/assets/dovun-mark.svg';
import type { AssistantSource } from '../../../../server/src/domain/assistant-source.js';
import { PersonalDevicePicker, type DeviceChoice } from './PersonalDevicePicker.js';
import { PersonalTools, post, type Tool } from './PersonalTools.js';

type ReadGrant = {
  nodeName: string;
  projectName: string;
  operation: { kind: 'branch' } | { kind: 'text'; path: string; offset: number; length: number };
  approvalId?: string;
  projectRoot?: string;
};
export type Turn = {
  suggestRemember?: boolean;
  offlineReadable?: boolean;
  grant?: ReadGrant;
  choices: number[];
  deviceChoices?: DeviceChoice[];
  sources?: AssistantSource[];
  seq: number;
  question: string;
  answer: string;
  error: string;
  createdAt: string;
  kind: string;
  status: string;
  requestKey: string;
};
type Page = { timelineId: string; rows: Turn[]; hasOlder: boolean; hasNewer: boolean };
type Pending = { line?: string; question: string; requestKey: string; quote?: number };
// A model reply in a private timeline must not trigger remote image requests.
const privateMarkdown: ComponentProps<typeof MarkdownView>['components'] = {
  img: ({ alt }) => <span>{alt}</span>,
};
export function PersonalPage({
  scope,
  mobile,
  openNavigation,
}: {
  scope: string;
  mobile: boolean;
  openNavigation: () => void;
}) {
  const { t } = useTranslation('chat');
  const p = (key: string) => t('personal.' + key);
  const prefix = 'dovun.personal:' + scope;
  const [draft, setDraft] = useState(() => localStorage.getItem(prefix + ':draft') ?? '');
  const [pending, setPending] = useState<Pending | null>(() => {
    try {
      return JSON.parse(sessionStorage.getItem(prefix + ':pending') ?? 'null');
    } catch {
      return null;
    }
  });
  const [offlinePage] = useState<Page | undefined>(() => {
    try {
      const line = localStorage.getItem(prefix + ':line');
      return line
        ? (JSON.parse(localStorage.getItem(prefix + ':recent:' + line) ?? 'null') ?? undefined)
        : undefined;
    } catch {
      return undefined;
    }
  });
  const [cursor, setCursor] = useState('');
  const [factSource, setFactSource] = useState<Turn>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState(''),
    [menu, setMenu] = useState(false),
    [tool, setTool] = useState<Tool>();
  const [quote, setQuote] = useState<Turn>(),
    [original, setOriginal] = useState<Turn>();
  const [scrolled, setScrolled] = useState(false),
    [sendSeq, setSendSeq] = useState(0);
  const [source, setSource] = useState<AssistantSource>();
  const [acting, setActing] = useState(false);
  const deviceAction = useRef(false);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const historyTrigger = useRef<HTMLButtonElement>(null);
  const live = useRef(true),
    posting = useRef(false);
  const query = useQuery({
    queryKey: ['personal', scope, 'timeline'],
    networkMode: 'always',
    queryFn: () => api<Page>('/api/personal'),
    refetchInterval: (q) =>
      q.state.data?.rows.some((r) => ['running', 'pending', 'awaiting_approval', 'choosing'].includes(r.status)) ? 500 : 3500,
  });
  const line = query.data?.timelineId ?? localStorage.getItem(prefix + ':line') ?? undefined;
  useEffect(() => {
    const page = query.data;
    if (!page) return;
    let budget = 64000;
    const recent = page.rows
      .slice()
      .reverse()
      .filter((row) => {
        if (!row.offlineReadable || row.question.length + row.answer.length > budget) return false;
        budget -= row.question.length + row.answer.length;
        return true;
      })
      .slice(0, 12)
      .reverse();
    try {
      localStorage.setItem(prefix + ':line', page.timelineId);
      localStorage.setItem(
        prefix + ':recent:' + page.timelineId,
        JSON.stringify({ ...page, rows: recent, hasOlder: false, hasNewer: false }),
      );
    } catch {
      /* Storage quota can limit offline history. The live page remains usable. */
    }
  }, [prefix, query.data]);
  const history = useQuery({
    queryKey: ['personal', scope, line, cursor],
    enabled: !!line && !!cursor,
    networkMode: 'always',
    queryFn: () => api<Page>('/api/personal?line=' + encodeURIComponent(line!) + '&' + cursor),
    refetchInterval: 3500,
  });
  const visible = cursor
    ? history.data
    : (query.data ?? (offlinePage?.timelineId === line ? offlinePage : undefined));
  const rows = visible?.rows ?? [];
  const choosing = !cursor && !menu && !tool && !source && !original
    ? rows.find((row) => row.status === 'choosing' && row.deviceChoices?.length)
    : undefined;
  const busy = query.data?.rows.some((r) => r.status === 'running') ?? false;
  const refetch = () => {
    void query.refetch();
    if (cursor) void history.refetch();
  };
  const loadSource = useCallback((item: AssistantSource) => {
    const params = new URLSearchParams({ line: line ?? '' });
    if (item.revision) params.set('revision', String(item.revision));
    return api<{ title: string; content: string }>(
      `/api/personal/sources/${item.kind}/${encodeURIComponent(item.id)}?${params}`,
    );
  }, [line]);
  async function actOnRead(row: Turn, step: 'choose' | 'decision' | 'revoke', body: unknown) {
    if (!line || deviceAction.current || posting.current) return;
    deviceAction.current = true;
    setActing(true);
    setError('');
    try {
      await api(`/api/personal/reads/${row.seq}/${step}?line=${encodeURIComponent(line)}`, post(body));
      if (step === 'revoke' && quote?.seq === row.seq) setQuote(undefined);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      await query.refetch();
      if (cursor) await history.refetch();
      deviceAction.current = false;
      setActing(false);
    }
  }
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  function changeDraft(value: string) {
    localStorage.setItem(prefix + ':draft', value);
    setDraft(value);
  }
  function savePending(value: Pending | null) {
    if (value) sessionStorage.setItem(prefix + ':pending', JSON.stringify(value));
    else sessionStorage.removeItem(prefix + ':pending');
    setPending(value);
  }
  async function send(existing?: Pending) {
    if (posting.current || (existing?.line && line && existing.line !== line)) return;
    const body = existing
      ? { ...existing, line: existing.line ?? line }
      : { line, requestKey: crypto.randomUUID(), question: draft.trim(), quote: quote?.seq };
    if (!body.question) return;
    posting.current = true;
    setSending(true);
    setError('');
    try {
      savePending(body);
      if (!line) {
        void query.refetch();
        return;
      }
      await api(
        '/api/personal/send?line=' + encodeURIComponent(line),
        post({ requestKey: body.requestKey, question: body.question, quote: body.quote }),
      );
      if (!live.current) return;
      savePending(null);
      if (
        localStorage.getItem(prefix + ':draft') === body.question ||
        localStorage.getItem(prefix + ':draft')?.trim() === body.question
      )
        changeDraft('');
      setQuote(undefined);
      setCursor('');
      setSendSeq((n) => n + 1);
      refetch();
    } catch (e) {
      if (!live.current) return;
      if (e instanceof ApiError && e.status && e.status < 500) savePending(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      posting.current = false;
      if (live.current) setSending(false);
    }
  }
  useEffect(() => {
    if (
      pending &&
      (!pending.line || line === pending.line) &&
      query.data?.rows.some((r) => r.requestKey === pending.requestKey)
    ) {
      savePending(null);
      if (localStorage.getItem(prefix + ':draft')?.trim() === pending.question) changeDraft('');
    }
  }, [query.data, pending, line]);
  useEffect(() => {
    // Network recovery replays only an ordinary chat under its original scope/key.
    const retry = () => {
      if (pending && line && (!pending.line || pending.line === line)) void send(pending);
    };
    window.addEventListener('online', retry);
    if (pending && !pending.line && line) retry();
    return () => window.removeEventListener('online', retry);
  }, [pending, line]);
  useEffect(() => {
    if (!quote || quote.kind !== 'device') return;
    if (rows.find((row) => row.seq === quote.seq)?.status === 'revoked') setQuote(undefined);
  }, [visible, quote]);
  function choose(next: Tool, source?: Turn) {
    setFactSource(source);
    setMenu(false);
    setTool(next);
  }
  const openOriginal = async (seq: number) => {
    try {
      setOriginal(await api<Turn>('/api/personal/originals/' + seq + '?line=' + line));
      setTool(undefined);
    } catch (e) {
      setError(String(e));
    }
  };
  return (
    <ConversationShell
      as="section"
      aria-label={p('title')}
      presentation="direct"
      data-assistant-v2=""
      data-testid="personal-assistant"
      className="h-full"
      scrolled={scrolled}
      header={{
        title: <h2 className="assistant-v2-title">{p('title')}</h2>,
        nav: mobile
          ? {
              extra: (
                <NavIconButton icon={<PanelLeft />} label={t('app:shell.mainNav')} onClick={openNavigation} />
              ),
            }
          : undefined,
        actions: (
          <NavIconButton ref={historyTrigger} icon={<Search />} label={p('originals')} onClick={() => choose('originals')} />
        ),
      }}
      composerLead={
        <>
          {((!choosing && error) || query.error || history.error) && (
            <p role="alert">{(!choosing && error) || query.error?.message || history.error?.message}</p>
          )}
          {pending && (
            <div role="status">
              <span>
                {p('queued')} · {pending.question}
              </span>{' '}
              <Button
                disabled={sending || !line || (!!pending.line && line !== pending.line)}
                onClick={() => send(pending)}
              >
                {p('retry')}
              </Button>
            </div>
          )}
          {quote && (
            <Button variant="ghost" onClick={() => setQuote(undefined)}>
              {p('removeQuote')} · {quote.question.slice(0, 60)}
            </Button>
          )}
        </>
      }
      composer={
        <ChatComposer
          input={draft}
          busy={false}
          onChange={changeDraft}
          onSend={(e) => {
            e.preventDefault();
            void send();
          }}
          listenForAssistantFocus={false}
          maxLength={8000}
          placeholder={p(rows.length ? 'keepTalking' : 'welcome')}
          sendDisabled={sending || busy || !!pending}
          tools={<ComposerToolsButton ref={toolsTrigger} testId="personal-tools" open={menu} onClick={() => setMenu(true)} />}
        />
      }
      overlays={
        <>
          {menu && (
            <ConversationSheet title={t('chatPanel.inputTools')} returnFocus={toolsTrigger} onClose={() => setMenu(false)}>
              <Surface tone="sheet" className="workspace-rows">
                <Button type="button" variant="row" size="bare" className="workspace-row min-h-11 gap-2" disabled={!line} onClick={() => choose('facts')}>
                  <BookOpen size={17} aria-hidden="true" />{p('facts')}
                </Button>
                <Button type="button" variant="row" size="bare" className="workspace-row min-h-11 gap-2" disabled={!line} onClick={() => choose('device')}>
                  <Laptop size={17} aria-hidden="true" />{p('device')}
                </Button>
              </Surface>
            </ConversationSheet>
          )}
          {line && tool && (
            <PersonalTools
              key={tool}
              line={line}
              tool={tool}
              draft={factSource?.question ?? draft}
              sourceSeq={factSource?.seq}
              close={() => setTool(undefined)}
              refresh={refetch}
              returnFocus={tool === 'originals' ? historyTrigger : toolsTrigger}
              quote={(row) => void openOriginal(row.seq)}
            />
          )}
          {original && (
            <ConversationSheet title={p('originals')} onClose={() => setOriginal(undefined)}>
              <p>{original.createdAt}</p>
              <p className="whitespace-pre-wrap">{original.question}</p>
              <p className="whitespace-pre-wrap">{original.answer}</p>
              {['chat', 'device'].includes(original.kind) && original.status !== 'revoked' && (
                <Button
                  onClick={() => {
                    setQuote(original);
                    setOriginal(undefined);
                  }}
                >
                  {p('quote')}
                </Button>
              )}
            </ConversationSheet>
          )}
          {choosing && <PersonalDevicePicker key={choosing.seq} choices={choosing.deviceChoices!} busy={acting} error={error}
            returnFocus={toolsTrigger}
            choose={(choice) => void actOnRead(choosing, 'choose', { nodeId: choice.nodeId, locationId: choice.id })}
            cancel={() => void actOnRead(choosing, 'choose', { cancel: true })}
          />}
          {source && <SourcePreview source={source} loadSource={loadSource} onClose={() => setSource(undefined)} />}
        </>
      }
    >
      <ConversationScroller onScrolledChange={setScrolled} followKey={[visible]} sendSeq={sendSeq}
        before={visible && !rows.length && !cursor && <div className="dovun-assistant-welcome">
          <img src={mark} alt="" />
          <h3>{p('welcome')}</h3>
        </div>}>
        {visible?.hasOlder && rows.length > 0 && (
          <Button variant="ghost" onClick={() => setCursor('before=' + rows[0].seq)}>
            {t('messageList.loadOlder')}
          </Button>
        )}
        {cursor && (
          <Button variant="ghost" onClick={() => setCursor('')}>
            {p('latest')}
          </Button>
        )}
        {rows.map((row) => (
          <div className="assistant-turn" data-seq={row.seq} key={row.seq}>
            <ConversationMessage role="user">
              <span className="whitespace-pre-wrap">{row.question}</span>
            </ConversationMessage>
            <ConversationMessage role="assistant" after={!!row.sources?.length && <div className="assistant-answer-footer">
              <SourceLinks sources={row.sources} onSelect={setSource} />
            </div>}>
              {row.kind === 'chat' && row.answer && <CitationContext.Provider value={{ sources: row.sources ?? [], onSelect: setSource }}>
                <MarkdownView content={row.answer} components={privateMarkdown} responsiveTables streaming={row.status === 'running'} />
              </CitationContext.Provider>}
              {row.kind === 'memory' && row.answer && <p>{row.answer}</p>}
              {row.grant && <ReadScope grant={row.grant} pending={row.status === 'awaiting_approval'} />}
              {row.kind === 'device' && row.status === 'completed' && <div data-testid="personal-read-receipt"
                className="whitespace-pre-wrap break-words font-mono text-sm">{row.answer}</div>}
              {row.error && <p role="status">{row.error}</p>}
              {row.status === 'running' && <p role="status">{p('waiting')}</p>}
              {row.status === 'pending' && <p role="status">{p('waitingForDevice')}</p>}
              {row.status === 'choosing' && <p role="status">{p('chooseDeviceHint')}</p>}
              {row.choices?.map((seq) => (
                <Button
                  key={seq}
                  variant="ghost"
                  onClick={() => void openOriginal(seq)}
                >
                  {p('originals')} #{seq}
                </Button>
              ))}
              {!cursor && row.seq === rows[rows.length - 1]?.seq && row.suggestRemember && (
                <Button variant="ghost" onClick={() => choose('facts', row)}>
                  {p('remember')}
                </Button>
              )}
              {row.grant && ['pending', 'completed'].includes(row.status) && (
                <>
                  {row.status === 'completed' && (
                    <Button variant="ghost" onClick={() => setQuote(row)}>
                      {p('quote')}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    disabled={acting}
                    onClick={() => void actOnRead(row, 'revoke', {})}
                  >
                    {p('revoke')}
                  </Button>
                </>
              )}
            </ConversationMessage>
            {row.status === 'awaiting_approval' && row.grant?.approvalId && (
              <DecisionLayoutProvider value>
                <ApprovalCard
                  title={p(row.grant.operation.kind)}
                  approval={{ approvalId: row.grant.approvalId, status: 'pending', toolName: 'execute_personal_read',
                    arguments: { [p('deviceLabel')]: row.grant.nodeName, [p('projectLabel')]: row.grant.projectName, [p('scopeLabel')]: readScope(row.grant, p) } }}
                  pending={acting || sending}
                  onApprove={(approvalId) => void actOnRead(row, 'decision', { approvalId, approve: true })}
                  onReject={(approvalId) => void actOnRead(row, 'decision', { approvalId, approve: false })}
                />
              </DecisionLayoutProvider>
            )}
          </div>
        ))}
        {visible?.hasNewer && rows.length > 0 && (
          <Button variant="ghost" onClick={() => setCursor('after=' + rows[rows.length - 1].seq)}>
            {p('newer')}
          </Button>
        )}
      </ConversationScroller>
    </ConversationShell>
  );
}

function readScope(grant: ReadGrant, label: (key: string) => string) {
  const { operation } = grant;
  return operation.kind === 'branch' ? label('branch') : [
    operation.path, label('offset') + ' ' + operation.offset, label('length') + ' ' + operation.length,
  ].join(' · ');
}

function ReadScope({ grant, pending }: { grant: ReadGrant; pending: boolean }) {
  const { t } = useTranslation('chat');
  return <div className="break-words">
    {pending && <p>{t('personal.readApproval', { computer: grant.nodeName, project: grant.projectName })}</p>}
    <p className="text-xs text-muted-foreground">
      {[grant.nodeName, grant.projectName, pending ? grant.projectRoot : undefined, readScope(grant, (key) => t('personal.' + key))]
        .filter(Boolean).join(' · ')}
    </p>
  </div>;
}
