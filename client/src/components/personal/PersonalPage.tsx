import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { PanelLeft, Search } from 'lucide-react';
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
import { PersonalTools, post, type Tool } from './PersonalTools.js';

type ReadGrant = {
  nodeName: string;
  projectName: string;
  operation: { kind: 'branch' | 'text'; path?: string; offset?: number; length?: number };
};
export type Turn = {
  suggestRemember?: boolean;
  offlineReadable?: boolean;
  grant?: ReadGrant;
  choices: number[];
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
  const live = useRef(true),
    posting = useRef(false);
  const query = useQuery({
    queryKey: ['personal', scope, 'timeline'],
    networkMode: 'always',
    queryFn: () => api<Page>('/api/personal'),
    refetchInterval: (q) =>
      q.state.data?.rows.some((r) => ['running', 'pending'].includes(r.status)) ? 500 : 3500,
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
  const busy = query.data?.rows.some((r) => r.status === 'running') ?? false;
  const refetch = () => {
    void query.refetch();
    if (cursor) void history.refetch();
  };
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
  const openOriginal = async (row: Turn) => {
    try {
      setOriginal(await api<Turn>('/api/personal/originals/' + row.seq + '?line=' + line));
      setTool(undefined);
    } catch (e) {
      setError(String(e));
    }
  };
  return (
    <ConversationShell
      presentation="direct"
      data-testid="personal-assistant"
      className="h-full"
      scrolled={scrolled}
      header={{
        title: p('title'),
        nav: mobile
          ? {
              extra: (
                <NavIconButton icon={<PanelLeft />} label={t('app:shell.mainNav')} onClick={openNavigation} />
              ),
            }
          : undefined,
        actions: (
          <NavIconButton icon={<Search />} label={p('originals')} onClick={() => choose('originals')} />
        ),
      }}
      composerLead={
        <>
          {(error || query.error || history.error) && (
            <p role="alert">{error || query.error?.message || history.error?.message}</p>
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
          sendDisabled={sending || busy || !!pending}
          tools={<ComposerToolsButton testId="personal-tools" open={menu} onClick={() => setMenu(true)} />}
        />
      }
      overlays={
        <>
          {menu && (
            <ConversationSheet title={t('chatPanel.inputTools')} onClose={() => setMenu(false)}>
              {(['facts', 'device'] as const).map((key) => (
                <Button key={key} disabled={!line} onClick={() => choose(key)}>
                  {p(key)}
                </Button>
              ))}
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
              quote={(row) => void openOriginal(row)}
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
        </>
      }
    >
      <ConversationScroller onScrolledChange={setScrolled} followKey={[visible]} sendSeq={sendSeq}>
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
            <ConversationMessage role="assistant">
              <div className="whitespace-pre-wrap break-words">{row.answer}</div>
              {row.grant && (
                <p className="text-xs text-muted-foreground">
                  {[
                    row.grant.nodeName,
                    row.grant.projectName,
                    p(row.grant.operation.kind),
                    row.grant.operation.path,
                    row.grant.operation.kind === 'text'
                      ? p('offset') +
                        ' ' +
                        row.grant.operation.offset +
                        ' · ' +
                        p('length') +
                        ' ' +
                        row.grant.operation.length
                      : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </p>
              )}
              {row.error && <p role="status">{row.error}</p>}
              {['pending', 'running'].includes(row.status) && <p role="status">{p('waiting')}</p>}
              {row.choices?.map((seq) => (
                <Button
                  key={seq}
                  variant="ghost"
                  onClick={async () => {
                    try {
                      setOriginal(await api<Turn>('/api/personal/originals/' + seq + '?line=' + line));
                    } catch (e) {
                      setError(String(e));
                    }
                  }}
                >
                  {p('originals')} #{seq}
                </Button>
              ))}
              {!cursor && row.seq === rows[rows.length - 1]?.seq && row.suggestRemember && (
                <Button variant="ghost" onClick={() => choose('facts', row)}>
                  {p('remember')}
                </Button>
              )}
              {row.grant && row.status !== 'revoked' && (
                <>
                  {row.status === 'completed' && (
                    <Button variant="ghost" onClick={() => setQuote(row)}>
                      {p('quote')}
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    onClick={async () => {
                      try {
                        await api('/api/personal/reads/' + row.seq + '/revoke?line=' + line, post({}));
                        refetch();
                        if (quote?.seq === row.seq) setQuote(undefined);
                      } catch (e) {
                        setError(String(e));
                      }
                    }}
                  >
                    {p('revoke')}
                  </Button>
                </>
              )}
            </ConversationMessage>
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
