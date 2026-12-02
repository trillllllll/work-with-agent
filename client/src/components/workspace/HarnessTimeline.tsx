import { memo, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronRight, CircleAlert, FileText, ImageIcon, ListChecks, LoaderCircle, Search, Terminal, Wrench } from 'lucide-react';
import { createBottomPin } from '@/components/chat/bottom-pin.js';
import { ConversationMessage } from '@/components/chat/ConversationParts.js';
import { MarkdownView } from '@/components/shared/MarkdownView.js';
import { SvgBlock } from '@/components/shared/SvgBlock.js';
import { Disclosure, DisclosureTrigger } from '@/components/ui/disclosure.js';
import { Surface } from '@/components/ui/surface.js';
import { harnessNames, type HarnessArtifact, type HarnessMessage, type HarnessTool, type HarnessTurn, type HarnessView } from '../../../../server/src/node-agent/harness-protocol.js';
import './harness-timeline.css';

type Row = { kind: 'message'; item: HarnessMessage } | { kind: 'tool'; item: HarnessTool };
type Part = { kind: 'user'; message: HarnessMessage } | { kind: 'reply'; message: HarnessMessage } | { kind: 'process'; rows: Row[] };
export type Turn = { id: string; rows: Row[]; status?: HarnessTurn; artifacts: HarnessArtifact[] };

export function groupTurns(view: HarnessView, includeToolOnlyTurns = false) {
  const turns = new Map<string, Turn>();
  const rows: Row[] = [
    ...view.messages.map((item, index) => ({ kind: 'message' as const, item: item.order === undefined ? { ...item, order: index + 1 } : item })),
    ...(view.tools ?? []).map((item) => ({ kind: 'tool' as const, item })),
  ];
  const visible = new Set(view.messages.map((item) => item.turnId));
  if (view.turn) visible.add(view.turn.id);
  for (const row of rows.sort((a, b) => (a.item.order ?? 0) - (b.item.order ?? 0))) {
    const id = row.item.turnId;
    if (!includeToolOnlyTurns && !visible.has(id)) continue;
    const turn = turns.get(id) ?? { id, rows: [], artifacts: [] };
    turn.rows.push(row);
    turns.set(id, turn);
  }
  for (const status of view.turns ?? []) {
    const turn = turns.get(status.id);
    if (turn) turn.status = status;
  }
  if (view.turn) {
    const turn = turns.get(view.turn.id) ?? { id: view.turn.id, rows: [], artifacts: [] };
    turn.status = view.turn;
    turns.set(turn.id, turn);
  }
  for (const artifact of view.artifacts ?? []) {
    const turn = turns.get(artifact.turnId);
    if (turn?.rows.some((row) => row.kind === 'message' && row.item.id === artifact.messageId)) turn.artifacts.push(artifact);
  }
  return [...turns.values()];
}

// Insert older/live-only rows before the next shared anchor, without duplicating a turn or item.
function mergeOrdered<T>(history: T[], live: T[], key: (value: T) => string, merge: (history: T, live: T) => T) {
  const ordered = new Map(history.map((value) => [key(value), value]));
  const before = new Map<string, T[]>();
  let unanchored: T[] = [];
  for (const value of live) {
    const id = key(value);
    const previous = ordered.get(id);
    if (previous === undefined) { unanchored.push(value); continue; }
    if (unanchored.length) { before.set(id, unanchored); unanchored = []; }
    ordered.set(id, merge(previous, value));
  }
  return [...[...ordered].flatMap(([id, value]) => [...(before.get(id) ?? []), value]), ...unanchored];
}

export function mergeTurns(history: Turn[], current: Turn[], preferCommittedHistory = false) {
  return mergeOrdered(history, current, (turn) => turn.id, (older, newer) => ({
    ...newer, status: newer.status ?? older.status,
    rows: mergeOrdered(older.rows, newer.rows, (row) => row.item.id, (historyRow, row) => {
      // A DSH commit can reach history before the reconnecting client sees its final event.
      if (preferCommittedHistory && historyRow.kind === 'message' && historyRow.item.streaming === false
          && row.kind === 'message' && row.item.streaming) return historyRow;
      return row;
    }),
    artifacts: mergeOrdered(older.artifacts, newer.artifacts, (artifact) => artifact.id, (_older, artifact) => artifact),
  }));
}

function parts(rows: Row[]) {
  const answers = rows.flatMap((row) => row.kind === 'message' && row.item.role === 'assistant' && row.item.phase !== 'commentary' ? [row.item] : []);
  const final = answers.some((item) => item.phase === 'final_answer') ? undefined : answers[answers.length - 1]?.id;
  const result: Part[] = [];
  for (const row of rows) {
    if (row.kind === 'message') {
      if (row.item.role === 'user') { result.push({ kind: 'user', message: row.item }); continue; }
      if (!row.item.text) continue;
      if (row.item.phase === 'final_answer' || row.item.id === final) { result.push({ kind: 'reply', message: row.item }); continue; }
    }
    const previous = result[result.length - 1];
    if (previous?.kind === 'process') previous.rows.push(row);
    else result.push({ kind: 'process', rows: [row] });
  }
  return result;
}

const visualizationDirective = '\uE200visualize\uE202';

function harnessReplyText(content: string) {
  const text = content.replace(/\uE200visualize\uE202[^\uE200\uE201\r\n]*\uE201/g, '');
  const start = text.lastIndexOf('\uE200');
  if (start === -1) return text;
  const tail = text.slice(start);
  // A streaming delta can stop inside a directive. Keep it out of the visible reply as well.
  if (visualizationDirective.startsWith(tail) || (tail.startsWith(visualizationDirective) && !/[\uE201\r\n]/.test(tail))) return text.slice(0, start);
  return text;
}

const HarnessMarkdown = memo(function HarnessMarkdown({ message, active, reveal }: { message: HarnessMessage; active: boolean; reveal: boolean }) {
  const { t } = useTranslation('workspace');
  const streaming = active && message.streaming !== false;
  return <div className={streaming ? 'streaming-caret' : undefined}>
    <MarkdownView content={harnessReplyText(message.text)} streaming={streaming} revealAdditions={reveal} responsiveTables diagrams chatSvg
      components={{
        img: ({ alt }) => alt ? <span>{alt}</span> : null,
        a: ({ href, children }) => !href || (/\.svg(?:$|#)/i.test(href) && !/^https?:\/\//i.test(href))
          ? <span title={t('harness.artifact.localFile')}>{children}</span>
          : <a href={href} target="_blank" rel="noreferrer" className="text-brand-link underline underline-offset-2">{children}</a>,
      }} />
  </div>;
});

function ToolOutput({ result, label }: { result: string; label: string }) {
  const scroll = useRef<HTMLPreElement>(null);
  const [pin] = useState(createBottomPin);
  useLayoutEffect(() => {
    const element = scroll.current;
    if (!element) return;
    const top = pin.onResize(element);
    if (top !== null) element.scrollTop = top;
  }, [pin, result]);
  return <pre ref={scroll} aria-label={label} tabIndex={0} onScroll={(event) => pin.onScroll(event.currentTarget)}
    className="harness-tool-output glass-scrollbar whitespace-pre-wrap [overflow-wrap:anywhere]">{result}</pre>;
}

const toolIcons = { command: Terminal, fileChange: FileText, webSearch: Search, tool: Wrench, image: ImageIcon };

function useDisclosureChoice(key: string) {
  const storageKey = 'dovun-harness-disclosure:' + key;
  const [choice, setChoice] = useState<boolean | undefined>(() => {
    try {
      const saved = sessionStorage.getItem(storageKey);
      return saved === null ? undefined : saved === 'open';
    } catch { return undefined; }
  });
  return [choice, (open: boolean) => {
    setChoice(open);
    try { sessionStorage.setItem(storageKey, open ? 'open' : 'closed'); } catch { /* Keep the current selection in memory. */ }
  }] as const;
}

const ToolRow = memo(function ToolRow({ tool, sessionId }: { tool: HarnessTool; sessionId: string }) {
  const { t } = useTranslation('workspace');
  const Icon = toolIcons[tool.kind];
  const running = tool.status === 'running';
  const status = t('harness.toolStatus.' + tool.status);
  const [choice, setChoice] = useDisclosureChoice(sessionId + ':tool:' + tool.turnId + ':' + tool.id);
  const open = choice ?? (running && tool.kind === 'command');
  const detailed = tool.kind === 'command' || Boolean(tool.files?.length || tool.output);
  const summary = <>
    <Icon className="size-4 shrink-0" aria-hidden="true" />
    <span className="min-w-0 flex-1">
      <span>{t('harness.tool.' + tool.kind)}</span>
      {tool.title && (tool.kind !== 'command' || !open) && <span className="harness-tool-title">{tool.title}</span>}
    </span>
    <span className="shrink-0 text-xs" data-tool-status={tool.status}>{status}</span>
  </>;
  return <li data-harness-tool={tool.id}>
    {detailed ? <Disclosure open={open} onToggle={(event) => {
      if (event.currentTarget.open !== open) setChoice(event.currentTarget.open);
    }}>
      <DisclosureTrigger className="harness-tool-trigger">{summary}<ChevronRight className={open ? 'size-3.5 rotate-90' : 'size-3.5'} aria-hidden="true" /></DisclosureTrigger>
      <Surface tone="subtle" className="harness-tool-detail">
        {tool.kind === 'command' && tool.title && <code className="block whitespace-pre-wrap [overflow-wrap:anywhere]">{tool.title}</code>}
        {tool.files?.length ? <ul className="space-y-1">{tool.files.map((file, index) => {
          const diff = tool.diffs?.find((item) => item.path === file);
          return <li key={file + index}>
            {!diff ? <code className="[overflow-wrap:anywhere]">{file}</code> : <Disclosure>
              <DisclosureTrigger className="flex flex-wrap items-center gap-2 text-left">
                <code className="min-w-0 [overflow-wrap:anywhere]">{file}</code>
                <span className="text-xs tabular-nums text-muted-foreground">+{diff.added} / −{diff.removed}</span>
              </DisclosureTrigger>
              <ToolOutput result={diff.patch} label={t('harness.files.diff')} />
              {diff.truncated && <p className="text-xs text-muted-foreground">{t('harness.files.diffTruncated')}</p>}
            </Disclosure>}
          </li>;
        })}</ul> : null}
        {tool.output ? <>
          {tool.truncated && <p className="text-muted-foreground">{t('harness.tool.tail')}</p>}
          <ToolOutput result={tool.output} label={t(tool.kind === 'command' ? 'harness.tool.output' : 'harness.tool.result')} />
        </> : tool.kind === 'command' && <p className="text-muted-foreground">{t(running ? 'harness.tool.waitingOutput' : 'harness.tool.noOutput')}</p>}
        {tool.exitCode !== undefined && <p className="text-muted-foreground">{t('harness.tool.exitCode', { code: tool.exitCode })}</p>}
      </Surface>
    </Disclosure> : <div className="harness-tool-trigger">{summary}</div>}
  </li>;
});

type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 合并一轮里所有文件变更：同一路径的增删行数相加。 */
function changedFiles(tools: HarnessTool[]) {
  const files = new Map<string, { path: string; added: number; removed: number; patch?: string; truncated?: boolean }>();
  for (const tool of tools) {
    if (tool.kind !== 'fileChange') continue;
    for (const path of tool.files ?? []) if (!files.has(path)) files.set(path, { path, added: 0, removed: 0 });
    for (const diff of tool.diffs ?? []) {
      const file = files.get(diff.path) ?? { path: diff.path, added: 0, removed: 0 };
      files.set(diff.path, { ...file, added: file.added + diff.added, removed: file.removed + diff.removed,
        patch: file.patch ? file.patch + '\n' + diff.patch : diff.patch, truncated: file.truncated || diff.truncated });
    }
  }
  return [...files.values()];
}

/** 一行摘要：运行 3 条命令 · 修改 2 个文件 +12 −3 · 1 次工具调用。 */
function processSummary(rows: Row[], t: Translate) {
  const tools = rows.flatMap((row) => row.kind === 'tool' ? [row.item] : []);
  const commands = tools.filter((tool) => tool.kind === 'command').length;
  const others = tools.filter((tool) => tool.kind !== 'command' && tool.kind !== 'fileChange').length;
  const files = changedFiles(tools);
  const added = files.reduce((sum, file) => sum + file.added, 0), removed = files.reduce((sum, file) => sum + file.removed, 0);
  const parts = [
    commands && t('harness.summary.commands', { count: commands }),
    files.length && t('harness.summary.files', { count: files.length }) + (added || removed ? ' ' + t('harness.summary.lines', { added, removed }) : ''),
    others && t('harness.summary.tools', { count: others }),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('harness.activity');
}

function ChangedFiles({ tools }: { tools: HarnessTool[] }) {
  const { t } = useTranslation('workspace');
  const files = changedFiles(tools);
  if (!files.length) return null;
  const added = files.reduce((sum, file) => sum + file.added, 0), removed = files.reduce((sum, file) => sum + file.removed, 0);
  return <Disclosure tone="subtle" className="harness-changes" data-harness-changes>
    <DisclosureTrigger className="harness-tool-trigger">
      <FileText className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 text-foreground">{t('harness.changes.title', { count: files.length })}</span>
      {(added || removed) > 0 && <span className="shrink-0 text-xs tabular-nums">{t('harness.summary.lines', { added, removed })}</span>}
      <ChevronRight className="harness-changes-chevron size-3.5" aria-hidden="true" />
    </DisclosureTrigger>
    <ul className="harness-changes-list">{files.map((file) => <li key={file.path}>
      {file.patch ? <Disclosure>
        <DisclosureTrigger className="harness-changes-file">
          <code className="min-w-0 flex-1 [overflow-wrap:anywhere]">{file.path}</code>
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{t('harness.summary.lines', { added: file.added, removed: file.removed })}</span>
        </DisclosureTrigger>
        <ToolOutput result={file.patch} label={t('harness.files.diff')} />
        {file.truncated && <p className="text-xs text-muted-foreground">{t('harness.files.diffTruncated')}</p>}
      </Disclosure> : <div className="harness-changes-file"><code className="[overflow-wrap:anywhere]">{file.path}</code></div>}
    </li>)}</ul>
  </Disclosure>;
}

function Process({ rows, active, liveMessageId, sessionId, compact }: { rows: Row[]; active: boolean; liveMessageId?: string; sessionId: string; compact?: boolean }) {
  const { t } = useTranslation('workspace');
  const first = rows[0].item;
  const [choice, setChoice] = useDisclosureChoice(sessionId + ':process:' + first.turnId + ':' + first.id);
  const open = choice ?? active;
  const tools = rows.filter((row) => row.kind === 'tool').length;
  return <Disclosure className="assistant-process" data-harness-process open={open} onToggle={(event) => {
    if (event.currentTarget.open !== open) setChoice(event.currentTarget.open);
  }}>
    <DisclosureTrigger className="assistant-process-trigger">
      {active ? <LoaderCircle className="size-4 shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />
        : <ListChecks className="size-4 shrink-0" aria-hidden="true" />}
      <span className="assistant-process-title">{compact ? processSummary(rows, t) : t('harness.activity')}</span>
      {!compact && !!tools && <span className="text-xs text-muted-foreground">{t('harness.tool.count', { count: tools })}</span>}
      <ChevronRight className={'assistant-process-chevron ' + (open ? 'rotate-90' : '')} aria-hidden="true" />
    </DisclosureTrigger>
    <ol className="harness-process-items assistant-process-body">
      {rows.map((row) => row.kind === 'tool' ? <ToolRow key={row.item.id} tool={row.item} sessionId={sessionId} />
        : <li key={row.item.id}><HarnessMarkdown message={row.item} active={active} reveal={liveMessageId === row.item.id} /></li>)}
    </ol>
  </Disclosure>;
}

function ArtifactCard({ artifact }: { artifact: HarnessArtifact }) {
  const { t } = useTranslation('workspace');
  const [open, setOpen] = useState(false);
  return <Disclosure tone="subtle" className="harness-artifact" data-harness-artifact={artifact.id} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <DisclosureTrigger className="harness-tool-trigger">
      <ImageIcon className="size-4 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{artifact.name}</span>
      <span className="shrink-0 text-xs text-muted-foreground">{t('harness.artifact.preview')}</span>
      <ChevronRight className={open ? 'size-3.5 rotate-90' : 'size-3.5'} aria-hidden="true" />
    </DisclosureTrigger>
    {open && <div className="px-3"><SvgBlock source={artifact.source} chat /></div>}
  </Disclosure>;
}

export function HarnessUserMessage({ message, children }: {
  message: Pick<HarnessMessage, 'text' | 'attachmentNames'>; children?: ReactNode;
}) {
  return <ConversationMessage role="user" bubbleClassName="whitespace-pre-wrap [overflow-wrap:anywhere]" after={children}>
    {message.text}
    {message.attachmentNames?.map((file, index) => <span key={index} className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
      <FileText className="size-3.5" />{file}
    </span>)}
  </ConversationMessage>;
}

/**
 * compact：已完成的轮次不再显示「本轮完成」，执行过程折成一行摘要，回复后汇总改动文件，
 * 轮次操作只在悬停或聚焦时出现。不传时保持原来的完整显示。
 */
export function HarnessTimeline({ view, history, name, liveMessageId, approvalControls, turnControls, outgoing, sessionId, compact }: {
  view: HarnessView; history?: HarnessView[]; name: string; liveMessageId?: string; approvalControls?: ReactNode; compact?: boolean;
  sessionId: string;
  turnControls?: (turn: HarnessTurn, firstMessage?: HarnessMessage) => ReactNode;
  outgoing?: ReactNode;
}) {
  const { t } = useTranslation('workspace');
  const past = useMemo(() => (history ?? []).reduce<Turn[]>((turns, page) => mergeTurns(turns, groupTurns(page, true)), []), [history]);
  const turns = mergeTurns(past, groupTurns(view), name === harnessNames.dsh);
  return <ol aria-label={t('harness.conversation')} className="harness-conversation flex min-w-0 flex-col gap-5" data-compact={compact || undefined}>
    {turns.map((turn) => {
      const active = turn.status?.status === 'inProgress';
      const content = parts(turn.rows);
      const firstAssistant = content.findIndex((part) => part.kind !== 'user');
      const showByline = !compact || turn.status?.status !== 'completed';
      const actions = turn.status && turnControls?.(turn.status, content.find((part) => part.kind === 'user')?.message);
      const byline = <div className="harness-turn-byline" data-role="assistant">
        <Terminal className="size-3.5" aria-hidden="true" /><span>{name}</span>
        {turn.status && <span role={active || turn.id === view.turn?.id ? 'status' : undefined}>
          {active && <LoaderCircle className="size-3 animate-spin motion-reduce:animate-none" aria-hidden="true" />}
          {t('harness.turn.' + turn.status.status)}
        </span>}
      </div>;
      return <li key={turn.id} data-harness-turn={turn.id} className="flex min-w-0 flex-col gap-3">
        {content.map((part, index) => {
          if (part.kind === 'user') return <HarnessUserMessage key={part.message.id} message={part.message} />;
          const key = part.kind === 'reply' ? part.message.id : part.rows[0].item.id;
          return <ConversationMessage role="assistant" key={key}>
            {index === firstAssistant && showByline && byline}
            {part.kind === 'process' ? <Process rows={part.rows} active={active} liveMessageId={liveMessageId} sessionId={sessionId} compact={compact} />
              : <HarnessMarkdown message={part.message} active={active} reveal={liveMessageId === part.message.id} />}
          </ConversationMessage>;
        })}
        {firstAssistant < 0 && turn.status && showByline && <div className="assistant-message">{byline}</div>}
        {compact && <ChangedFiles tools={turn.rows.flatMap((row) => row.kind === 'tool' ? [row.item] : [])} />}
        {turn.status?.error && <p role="status" className="flex items-center gap-2 text-xs text-destructive"><CircleAlert className="size-4" aria-hidden="true" />{turn.status.error}</p>}
        {turn.artifacts.map((artifact) => <ArtifactCard key={artifact.id} artifact={artifact} />)}
        {turn.id === view.turn?.id && approvalControls}
        {actions && (compact ? <div className="harness-turn-actions">{actions}</div> : actions)}
      </li>;
    })}
    {outgoing}
  </ol>;
}
