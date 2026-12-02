import { useRef, useState, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { api, ApiError } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { Input } from '@/components/ui/input.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { ConversationSheet } from '@/components/chat/ConversationParts.js';
import {
  HarnessProjectPicker,
  type HarnessProject,
  type ProjectComputer,
} from '@/components/workspace/HarnessProjectPicker.js';
import { contractPost, personalPath, type Turn } from './personal-contract.js';

export type Tool = 'originals' | 'facts' | 'device';
type Fact = {
  id: string;
  sourceSeq: number;
  revision: number;
  content: string;
  work: boolean;
  study: boolean;
};
type PendingTool = { route: string; body: Record<string, unknown>; requestKey: string };
type Project = {
  id: string;
  nodeId: string;
  computer: string;
  name: string;
  path: string;
  online: boolean;
  supported: boolean;
};
export function PersonalTools({
  tool,
  line,
  v2,
  draft,
  sourceSeq,
  close,
  refresh,
  quote,
  returnFocus,
}: {
  tool: Tool;
  line: string;
  v2: boolean;
  draft: string;
  sourceSeq?: number;
  close: () => void;
  refresh: () => void;
  quote: (row: Turn) => void;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('chat');
  const p = (key: string) => t('personal.' + key);
  const [text, setText] = useState(tool === 'facts' ? draft : '');
  const [from, setFrom] = useState('');
  const [until, setUntil] = useState('');
  const [matches, setMatches] = useState<Turn[]>();
  const [nextMatch, setNextMatch] = useState<number | null>(null);
  const [factCursor, setFactCursor] = useState<number>();
  const [fact, setFact] = useState<Fact>();
  const [work, setWork] = useState(false),
    [study, setStudy] = useState(false);
  const [picker, setPicker] = useState(false);
  const [project, setProject] = useState<HarnessProject | null>(null);
  const [kind, setKind] = useState('branch'),
    [path, setPath] = useState('');
  const [offset, setOffset] = useState(0),
    [length, setLength] = useState(512);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const inFlight = useRef(false);
  const storageKey = 'dovun.personal.operation:' + line + ':' + tool;
  const [pending, setPending] = useState<PendingTool | null>(() =>
    v2 && tool === 'device' ? null : JSON.parse(sessionStorage.getItem(storageKey) ?? 'null'),
  );
  const facts = useQuery({
    queryKey: ['personal', line, 'facts', factCursor],
    queryFn: () =>
      api<Fact[]>('/api/personal/facts?line=' + line + (factCursor ? '&before=' + factCursor : '')),
    enabled: tool === 'facts',
  });
  const [versionCursor, setVersionCursor] = useState<number>();
  const versions = useQuery({
    queryKey: ['personal', line, 'versions', fact?.id, versionCursor],
    enabled: !!fact && tool === 'facts',
    queryFn: () =>
      api<Array<{ revision: number; content: string; sourceSeq: number; audiences: string[] }>>(
        '/api/personal/facts/' +
          encodeURIComponent(fact!.id) +
          '/versions?line=' +
          line +
          (versionCursor ? '&before=' + versionCursor : ''),
      ),
  });
  const projects = useQuery({
    queryKey: ['personal', line, 'projects'],
    queryFn: () =>
      api<{ items: Project[]; computers: ProjectComputer[] }>('/api/personal/projects?line=' + line),
    enabled: tool === 'device',
  });
  async function perform(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await action();
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  async function submit(route: string, body: Record<string, unknown>) {
    const operation = pending ?? { route, body, requestKey: crypto.randomUUID() };
    if (pending && (route !== pending.route || JSON.stringify(body) !== JSON.stringify(pending.body))) return;
    if (!v2 || tool !== 'device') sessionStorage.setItem(storageKey, JSON.stringify(operation));
    setPending(operation);
    try {
      await api(
        personalPath('/' + route, line),
        contractPost({ ...body, requestKey: operation.requestKey }, v2),
      );
      sessionStorage.removeItem(storageKey);
      setPending(null);
      refresh();
      close();
    } catch (e) {
      if (e instanceof ApiError && e.status && e.status < 500) {
        sessionStorage.removeItem(storageKey);
        setPending(null);
      }
      throw e;
    }
  }
  async function search(before?: number) {
    const query = new URLSearchParams({ q: text, line });
    if (from) query.set('from', new Date(from + 'T00:00:00').toISOString());
    if (until) {
      const end = new Date(until + 'T00:00:00');
      end.setDate(end.getDate() + 1);
      query.set('until', end.toISOString());
    }
    if (before) query.set('before', String(before));
    const result = await api<{ rows: Turn[]; before: number | null }>('/api/personal/originals?' + query);
    setMatches(result.rows);
    setNextMatch(result.before);
  }
  function memory(action: 'remember' | 'correct' | 'retire') {
    return perform(() =>
      submit('facts', {
        action,
        sourceSeq: action === 'remember' ? sourceSeq : undefined,
        memoryId: fact?.id,
        revision: fact?.revision,
        content: action === 'retire' ? undefined : text,
        audiences: [...(work ? ['work'] : []), ...(study ? ['study'] : [])],
      }),
    );
  }
  return (
    <ConversationSheet title={p(tool)} onClose={close} returnFocus={returnFocus}>
      <div className="grid gap-3 overflow-y-auto px-4 pb-4">
        {pending && (
          <div role="status">
            <p>{String(pending.body.question ?? pending.body.content ?? p(tool))}</p>
            <Button disabled={busy} onClick={() => perform(() => submit(pending.route, pending.body))}>
              {p('retry')}
            </Button>
          </div>
        )}
        {tool === 'originals' && (
          <>
            <Input
              aria-label={p('keyword')}
              placeholder={p('keyword')}
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setNextMatch(null);
                setMatches(undefined);
              }}
            />
            <label>
              {p('from')}
              <Input
                type="date"
                value={from}
                onChange={(e) => {
                  setFrom(e.target.value);
                  setNextMatch(null);
                }}
              />
            </label>
            <label>
              {p('until')}
              <Input
                type="date"
                value={until}
                onChange={(e) => {
                  setUntil(e.target.value);
                  setNextMatch(null);
                }}
              />
            </label>
            <Button disabled={busy} onClick={() => perform(() => search())}>
              {p('search')}
            </Button>
            {nextMatch && (
              <Button disabled={busy} onClick={() => perform(() => search(nextMatch))}>
                {p('olderMatches')}
              </Button>
            )}
            {matches?.length === 0 && !nextMatch && <p>{p('noResults')}</p>}
            {matches?.map((row) => (
              <Button
                key={row.seq}
                variant="row"
                className="h-auto whitespace-normal text-left"
                onClick={() => quote(row)}
              >
                {row.createdAt.slice(0, 10)} · {row.question.slice(0, 140)}
              </Button>
            ))}
          </>
        )}
        {tool === 'facts' && !pending && (
          <>
            {facts.data?.map((item) => (
              <Button
                key={item.id}
                variant="row"
                onClick={() => {
                  setFact(item);
                  setVersionCursor(undefined);
                  setText(item.content);
                  setWork(Boolean(item.work));
                  setStudy(Boolean(item.study));
                }}
              >
                {item.content}
              </Button>
            ))}
            {facts.data?.length === 40 && (
              <Button onClick={() => setFactCursor(facts.data?.[39].sourceSeq)}>{p('olderFacts')}</Button>
            )}
            {factCursor && <Button onClick={() => setFactCursor(undefined)}>{p('latest')}</Button>}
            {fact &&
              versions.data?.map((v) => (
                <Button
                  key={v.revision}
                  variant="ghost"
                  onClick={() =>
                    perform(async () =>
                      quote(await api<Turn>('/api/personal/originals/' + v.sourceSeq + '?line=' + line)),
                    )
                  }
                >
                  {p('source')} · v{v.revision} · {v.content.slice(0, 48)}
                </Button>
              ))}
            {versions.data?.length === 20 && (
              <Button onClick={() => setVersionCursor(versions.data?.[19].revision)}>
                {p('olderVersions')}
              </Button>
            )}
            <Input
              aria-label={p('fact')}
              placeholder={p('fact')}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <label>
              <Checkbox checked={work} onChange={(e) => setWork(e.target.checked)} /> {p('shareWork')}
            </label>
            <label>
              <Checkbox checked={study} onChange={(e) => setStudy(e.target.checked)} /> {p('shareStudy')}
            </label>
            <Button disabled={busy || !text.trim()} onClick={() => memory(fact ? 'correct' : 'remember')}>
              {p(fact ? 'correct' : 'remember')}
            </Button>
            {fact && (
              <Button variant="ghost" disabled={busy} onClick={() => memory('retire')}>
                {p('retire')}
              </Button>
            )}
          </>
        )}
        {tool === 'device' && !pending && (
          <>
            <Button variant="outline" onClick={() => setPicker(true)}>
              {project ? project.computerName + ' · ' + project.projectName : p('chooseProject')}
            </Button>
            <HarnessProjectPicker
              open={picker}
              onOpenChange={setPicker}
              onChange={setProject}
              value={project?.id}
              allowAll={false}
              folderConfirmation={{
                title: p('addProjectTitle'),
                description: p('addProjectHint'),
                confirm: p('addProject'),
              }}
              projects={(projects.data?.items ?? []).map((v) => ({
                id: v.id,
                nodeId: v.nodeId,
                path: v.path,
                projectName: v.name,
                computerName: v.computer,
                unavailableLabel: !v.online
                  ? t('workspace:harness.status.offline')
                  : !v.supported
                    ? t('workspace:harness.updateComputer')
                    : undefined,
              }))}
              computers={projects.data?.computers ?? []}
              browse={(nodeId, path) =>
                api(personalPath('/directories/browse', line), contractPost({ nodeId, path }, v2))
              }
              selectDirectory={(nodeId, path) =>
                api(personalPath('/directories/select', line), contractPost({ nodeId, path }, v2))
              }
            />
            {project && <p className="break-all text-xs text-muted-foreground">{project.path}</p>}
            <NativeSelect aria-label={p('capability')} value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="branch">{p('branch')}</option>
              <option value="text">{p('text')}</option>
            </NativeSelect>
            {kind === 'text' && (
              <>
                <Input
                  value={path}
                  placeholder={p('path')}
                  aria-label={p('path')}
                  onChange={(e) => setPath(e.target.value)}
                />
                <label>
                  {p('offset')}
                  <Input
                    type="number"
                    min={0}
                    max={262144}
                    value={offset}
                    onChange={(e) => setOffset(Number(e.target.value))}
                  />
                </label>
                <label>
                  {p('length')}
                  <Input
                    type="number"
                    min={1}
                    max={4096}
                    value={length}
                    onChange={(e) => setLength(Number(e.target.value))}
                  />
                </label>
                <p>{p('nonPrivate')}</p>
              </>
            )}
            <Button
              disabled={busy || !project || (kind === 'text' && !path.trim())}
              onClick={() =>
                project &&
                perform(() =>
                  submit('reads', {
                    nodeId: project.nodeId,
                    locationId: project.id,
                    projectPath: project.path,
                    question:
                      draft.trim() ||
                      [p(kind), project.computerName, project.projectName, kind === 'text' ? path : '']
                        .filter(Boolean)
                        .join(' · '),
                    selection: kind === 'branch' ? { kind } : { kind, path, offset, length },
                  }),
                )
              }
            >
              {p('requestRead')}
            </Button>
          </>
        )}
        {(error || facts.error || projects.error || versions.error) && (
          <p role="alert">{error || String(facts.error ?? projects.error ?? versions.error)}</p>
        )}
      </div>
    </ConversationSheet>
  );
}
