import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Activity, BookOpen, CalendarClock, Laptop, PanelLeft, Search } from 'lucide-react';
import { api, ApiError } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { NavIconButton } from '@/components/ui/nav-buttons.js';
import { ChatComposer } from '@/components/chat/ChatComposer.js';
import { ConversationShell } from '@/components/chat/ConversationShell.js';
import { ComposerToolsButton, ConversationSheet } from '@/components/chat/ConversationParts.js';
import { ConversationScroller } from '@/components/chat/ConversationScroller.js';
import { SourcePreview } from '@/components/chat/SourceLinks.js';
import { Surface } from '@/components/ui/surface.js';
import mark from '@/assets/dovun-mark.svg';
import type { AssistantSource } from '../../../../server/src/domain/assistant-source.js';
import { PersonalDevicePicker } from './PersonalDevicePicker.js';
import { PersonalTools, type Tool } from './PersonalTools.js';
import { PersonalSchedules } from './PersonalSchedules.js';
import { PersonalTurnRow, useExpired } from './PersonalTurnRow.js';
import {
  activeStates, canQuote, contractPost, offlineTimeline, personalPath, readActionBody, readDeadline, turnState,
  type ReadAction, type TimelinePage, type Turn,
} from './personal-contract.js';
import { usePersonalTimeline } from './usePersonalTimeline.js';

type Pending = { line?: string; question: string; requestKey: string; quote?: number };
type PersonalPageProps = { scope: string; mobile: boolean; openNavigation: () => void };

export function PersonalPage(props: PersonalPageProps) {
  return <PersonalTimeline key={props.scope} {...props} />;
}

function PersonalTimeline({ scope, mobile, openNavigation }: PersonalPageProps) {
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
  const [offlinePage] = useState<TimelinePage | undefined>(() => {
    try {
      const line = localStorage.getItem(prefix + ':line');
      if (!line) return;
      const page: TimelinePage | null = JSON.parse(localStorage.getItem(prefix + ':recent:' + line) ?? 'null');
      if (page?.timelineId === line) return offlineTimeline(page);
    } catch {
      return undefined;
    }
  });
  const [cursor, setCursor] = useState('');
  const [locatedSeq, setLocatedSeq] = useState<number>();
  const [factSource, setFactSource] = useState<Turn>();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [menu, setMenu] = useState(false);
  const [tool, setTool] = useState<Tool | 'activity' | 'schedules'>();
  const [pickerRow, setPickerRow] = useState<Turn>();
  const [quote, setQuote] = useState<Turn>();
  const [original, setOriginal] = useState<Turn>();
  const [scrolled, setScrolled] = useState(false);
  const [sendSeq, setSendSeq] = useState(0);
  const [source, setSource] = useState<{ item: AssistantSource; row: Turn }>();
  const [acting, setActing] = useState(false);
  const deviceAction = useRef(false);
  const toolsTrigger = useRef<HTMLButtonElement>(null);
  const activityTrigger = useRef<HTMLButtonElement>(null);
  const historyTrigger = useRef<HTMLButtonElement>(null);
  const live = useRef(true);
  const posting = useRef(false);
  const focusSeq = source?.row.seq ?? original?.seq ?? pickerRow?.seq ?? locatedSeq ?? quote?.seq;
  const timeline = usePersonalTimeline(scope, cursor, focusSeq, offlinePage?.timelineId);
  const { latest, history, activity, line, v2, displayed, rowAt, unavailable } = timeline;

  useEffect(() => {
    const page = latest.data;
    if (!page) return;
    try {
      localStorage.setItem(prefix + ':line', page.timelineId);
      localStorage.setItem(prefix + ':recent:' + page.timelineId, JSON.stringify(offlineTimeline(page)));
    } catch {
      /* Storage quota can limit offline history. The live page remains usable. */
    }
  }, [prefix, latest.data]);

  const visible = cursor ? history.data : latest.data ?? offlinePage;
  const located = locatedSeq !== undefined ? rowAt(locatedSeq) : undefined;
  const rows = locatedSeq !== undefined ? (located ? [located] : []) : (visible?.rows ?? []).flatMap((row) => {
    const current = displayed(row);
    return current ? [current] : [];
  });
  const candidate = pickerRow && displayed(pickerRow);
  const choosing = v2
    ? (candidate && turnState(candidate) === 'choosing' && candidate.deviceChoices?.length ? candidate : undefined)
    : (!cursor && !menu && !tool && !source && !original
      ? rows.find((row) => row.status === 'choosing' && row.deviceChoices?.length) : undefined);
  const choiceExpired = useExpired(choosing && readDeadline(choosing));
  const busy = !v2 && !!latest.data?.rows.some((row) => row.status === 'running');
  const visibleOriginal = original && displayed(original);
  const quoteCurrent = quote && displayed(quote);
  const sourceRow = source && displayed(source.row);
  const visibleSource = source && sourceRow && (sourceRow.kind !== 'device' || canQuote(sourceRow)) && sourceRow.sources?.some((item) =>
    item.kind === source.item.kind && item.id === source.item.id && item.revision === source.item.revision) ? source.item : undefined;
  const activeSeqs = activity.data ?? latest.data?.activeSeqs ?? [];
  const activeRows = activeSeqs.flatMap((seq) => {
    const row = rowAt(seq) ?? rows.find((item) => item.seq === seq);
    return row && activeStates.has(turnState(row)) ? [row] : [];
  });

  const refetch = () => {
    void latest.refetch();
    if (cursor) void history.refetch();
    if (v2) void activity.refetch();
  };
  const loadSource = useCallback((item: AssistantSource) => {
    const params = new URLSearchParams();
    if (item.revision) params.set('revision', String(item.revision));
    return api<{ title: string; content: string }>(
      personalPath(`/sources/${item.kind}/${encodeURIComponent(item.id)}`, line ?? '', params), { cache: 'no-store' },
    );
  }, [line]);
  async function actOnRead(row: Turn, action: ReadAction) {
    if (!line || !latest.data || deviceAction.current || (!v2 && posting.current)) return;
    const body = readActionBody(row, action, v2);
    if (!body) return;
    deviceAction.current = true;
    setActing(true);
    setError('');
    try {
      await api(personalPath(`/reads/${row.seq}/${action.step}`, line), contractPost(body, v2));
      if (action.step === 'choose') setPickerRow(undefined);
      if (action.step === 'revoke') {
        if (quote?.seq === row.seq) setQuote(undefined);
        if (original?.seq === row.seq) setOriginal(undefined);
        if (source?.row.seq === row.seq || source?.item.kind === 'personal_read' && source.item.id === String(row.seq)) {
          setSource(undefined);
        }
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      await Promise.allSettled([
        latest.refetch(),
        ...(cursor ? [history.refetch()] : []),
        ...(v2 ? [timeline.refreshTurn(row.seq), activity.refetch()] : []),
      ]);
      deviceAction.current = false;
      setActing(false);
    }
  }
  function errorText(e: unknown) {
    if (e instanceof ApiError) {
      if (e.code === 'PERSONAL_APPROVAL_EXPIRED') return p('approvalExpired');
      if (e.code === 'PERSONAL_STATE_CHANGED' || e.code === 'PERSONAL_CONTRACT_MISMATCH') return p('stateChanged');
    }
    return e instanceof Error ? e.message : String(e);
  }
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => {
    if (source && !visibleSource) setSource(undefined);
    if (original && !visibleOriginal) setOriginal(undefined);
    if (quote && (!quoteCurrent || !canQuote(quoteCurrent))) setQuote(undefined);
    if (pickerRow && !choosing) setPickerRow(undefined);
  }, [source, visibleSource, original, visibleOriginal, quote, quoteCurrent, pickerRow, choosing]);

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
      : { line, requestKey: crypto.randomUUID(), question: draft.trim(), quote: quoteCurrent?.seq };
    if (!body.question) return;
    posting.current = true;
    setSending(true);
    setError('');
    try {
      // Keep an unsent draft and its original key until the contract is known or the server accepts it.
      if (!line || !latest.data) {
        savePending(existing ?? { ...body, line: undefined });
        void latest.refetch();
        return;
      }
      savePending(body);
      const accepted = await api<Turn | { turn: Turn }>(personalPath('/send', line),
        contractPost({ requestKey: body.requestKey, question: body.question, quote: body.quote }, v2));
      if (!live.current) return;
      if (v2) await timeline.acceptTurn(line, 'turn' in accepted ? accepted.turn : accepted);
      savePending(null);
      if (localStorage.getItem(prefix + ':draft')?.trim() === body.question) changeDraft('');
      setQuote(undefined);
      setCursor('');
      setLocatedSeq(undefined);
      setSendSeq((n) => n + 1);
      refetch();
    } catch (e) {
      if (!live.current) return;
      if (e instanceof ApiError && e.status && e.status < 500) {
        if (e.code === 'PERSONAL_CONTRACT_MISMATCH') void latest.refetch();
        else savePending(null);
      }
      setError(errorText(e));
    } finally {
      posting.current = false;
      if (live.current) setSending(false);
    }
  }
  useEffect(() => {
    if (pending && (!pending.line || line === pending.line) && latest.data?.rows.some((r) => r.requestKey === pending.requestKey)) {
      savePending(null);
      if (quote?.seq === pending.quote) setQuote(undefined);
      if (localStorage.getItem(prefix + ':draft')?.trim() === pending.question) changeDraft('');
    }
  }, [latest.data, pending, line]);
  useEffect(() => {
    const retry = () => {
      if (pending && latest.data && line && (!pending.line || pending.line === line)) void send(pending);
    };
    window.addEventListener('online', retry);
    if (pending && !pending.line) retry();
    return () => window.removeEventListener('online', retry);
  }, [pending, line, v2, !!latest.data]);
  function choose(next: typeof tool, from?: Turn) {
    setFactSource(from);
    setMenu(false);
    setTool(next);
  }
  const openOriginal = async (seq: number) => {
    if (!line) return;
    try {
      const row = await api<Turn>(personalPath((v2 ? '/turns/' : '/originals/') + seq, line), { cache: 'no-store' });
      if (v2) timeline.merge(line, [row], [], true);
      setOriginal(row);
      setTool(undefined);
    } catch (e) {
      setError(errorText(e));
    }
  };
  function jump(next = '') {
    setLocatedSeq(undefined);
    setCursor(next);
  }
  const cancelChoice = () => {
    if (choosing) void actOnRead(choosing, { step: 'choose', choice: { cancel: true } });
  };

  return (
    <ConversationShell
      as="section" aria-label={p('title')} presentation="direct" data-assistant-v2=""
      data-testid="personal-assistant" className="h-full" scrolled={scrolled}
      header={{
        title: <h2 className="assistant-v2-title">{p('title')}</h2>,
        nav: mobile ? { extra: <NavIconButton icon={<PanelLeft />} label={t('app:shell.mainNav')} onClick={openNavigation} /> } : undefined,
        actions: (
          <>
            {v2 && <NavIconButton ref={activityTrigger} icon={<Activity />} label={p('activity')} onClick={() => choose('activity')} />}
            <NavIconButton ref={historyTrigger} icon={<Search />} label={p('originals')} onClick={() => choose('originals')} />
          </>
        ),
      }}
      composerLead={
        <>
          {((!choosing && error) || latest.error || history.error) && (
            <p role="alert">{(!choosing && error) || latest.error?.message || history.error?.message}</p>
          )}
          {pending && (
            <div role="status">
              <span>{p('queued')} · {pending.question}</span>{' '}
              <Button disabled={sending || !latest.data || (!!pending.line && line !== pending.line)} onClick={() => send(pending)}>
                {p('retry')}
              </Button>
            </div>
          )}
          {quoteCurrent && canQuote(quoteCurrent) && (
            <Button variant="ghost" onClick={() => setQuote(undefined)}>
              {p('removeQuote')} · {quoteCurrent.question.slice(0, 60)}
            </Button>
          )}
        </>
      }
      composer={
        <ChatComposer input={draft} busy={false} onChange={changeDraft}
          onSend={(e) => { e.preventDefault(); void send(); }}
          listenForAssistantFocus={false} maxLength={8000} placeholder={p(rows.length ? 'keepTalking' : 'welcome')}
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
                {v2 && <Button type="button" variant="row" size="bare" className="workspace-row min-h-11 gap-2" onClick={() => choose('schedules')}>
                  <CalendarClock size={17} aria-hidden="true" />{t('personal.schedule.title')}
                </Button>}
              </Surface>
            </ConversationSheet>
          )}
          {line && tool && tool !== 'activity' && tool !== 'schedules' && (
            <PersonalTools key={line + ':' + tool} line={line} v2={v2} tool={tool} draft={factSource?.question ?? draft}
              sourceSeq={factSource?.seq} close={() => setTool(undefined)} refresh={refetch}
              returnFocus={tool === 'originals' ? historyTrigger : toolsTrigger} quote={(row) => void openOriginal(row.seq)}
            />
          )}
          {line && v2 && tool === 'schedules' && <PersonalSchedules key={line} line={line} returnFocus={toolsTrigger} close={() => setTool(undefined)} />}
          {v2 && tool === 'activity' && (
            <ConversationSheet title={p('activity')} onClose={() => setTool(undefined)} returnFocus={activityTrigger}>
              <div className="grid gap-2 overflow-y-auto px-4 pb-4">
                {activity.error && <p role="alert">{activity.error.message}</p>}
                {activity.isPending && !activeRows.length && <p role="status">{p('loading')}</p>}
                {!activity.isPending && !activeRows.length && !activity.error && <p>{p('noActivity')}</p>}
                {activeRows.map((row) => (
                  <Button key={row.seq} variant="row" className="h-auto min-h-11 w-full whitespace-normal break-words py-2 text-left"
                    onClick={() => { setLocatedSeq(row.seq); setCursor(''); setTool(undefined); }}>
                    #{row.seq} · {row.question}
                  </Button>
                ))}
              </div>
            </ConversationSheet>
          )}
          {visibleOriginal && (
            <ConversationSheet title={p('originals')} onClose={() => setOriginal(undefined)} returnFocus={historyTrigger}>
              <div className="grid gap-2 overflow-y-auto px-4 pb-4">
                <p>{visibleOriginal.createdAt}</p>
                <p className="whitespace-pre-wrap break-words">{visibleOriginal.question}</p>
                {(visibleOriginal.kind !== 'device' || canQuote(visibleOriginal)) && (
                  <p className="whitespace-pre-wrap break-words">{visibleOriginal.answer}</p>
                )}
                {canQuote(visibleOriginal) && <Button className="min-h-11" onClick={() => { setQuote(visibleOriginal); setOriginal(undefined); }}>{p('quote')}</Button>}
                {v2 && <Button className="min-h-11" variant="outline" onClick={() => {
                  setLocatedSeq(visibleOriginal.seq); setCursor(''); setOriginal(undefined);
                }}>{p('showTurn')}</Button>}
              </div>
            </ConversationSheet>
          )}
          {choosing && <PersonalDevicePicker key={choosing.seq + ':' + (choosing.activity?.waitId ?? '')}
            choices={choosing.deviceChoices!} busy={acting} expired={choiceExpired} error={error} returnFocus={toolsTrigger}
            choose={(choice) => void actOnRead(choosing, { step: 'choose', choice: { nodeId: choice.nodeId, locationId: choice.id } })}
            cancel={cancelChoice} dismiss={v2 ? () => { setPickerRow(undefined); setError(''); } : undefined}
          />}
          {visibleSource && <SourcePreview source={visibleSource} loadSource={loadSource} onClose={() => setSource(undefined)} />}
        </>
      }
    >
      <ConversationScroller onScrolledChange={setScrolled} followKey={[visible, located]} sendSeq={sendSeq}
        before={visible && !rows.length && !cursor && locatedSeq === undefined && <div className="dovun-assistant-welcome">
          <img src={mark} alt="" /><h3>{p('welcome')}</h3>
        </div>}>
        {(located || visible?.hasOlder && rows.length > 0) && (
          <Button variant="ghost" className="min-h-11" onClick={() => jump('before=' + rows[0].seq)}>
            {t('messageList.loadOlder')}
          </Button>
        )}
        {(cursor || locatedSeq !== undefined) && <Button variant="ghost" className="min-h-11" onClick={() => jump()}>{p('latest')}</Button>}
        {locatedSeq !== undefined && !located && <p role="status">{timeline.focused.error?.message || (unavailable(locatedSeq) ? p('unavailable') : p('loading'))}</p>}
        {rows.map((row) => (
          <PersonalTurnRow key={row.seq} row={row} v2={v2} acting={acting || (!v2 && sending)}
            readOnly={!latest.data} suggestRemember={!cursor && locatedSeq === undefined && row.seq === rows[rows.length - 1]?.seq}
            actOnRead={(row, action) => void actOnRead(row, action)}
            onChoose={(row) => { setError(''); setPickerRow(row); }}
            onOriginal={(seq) => void openOriginal(seq)}
            onQuote={setQuote} onRemember={(row) => choose('facts', row)}
            onSource={(row, item) => setSource({ row, item })}
          />
        ))}
        {(located || visible?.hasNewer && rows.length > 0) && (
          <Button variant="ghost" className="min-h-11" onClick={() => jump('after=' + rows[rows.length - 1].seq)}>{p('newer')}</Button>
        )}
      </ConversationScroller>
    </ConversationShell>
  );
}
