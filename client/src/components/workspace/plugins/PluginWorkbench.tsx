import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { Checkbox } from '@/components/ui/checkbox.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { Textarea } from '@/components/ui/textarea.js';
import { Surface } from '@/components/ui/surface.js';
import { ConfirmDialog } from '@/components/dialogs/ConfirmDialog.js';
import { api } from '@/lib/api.js';
import { json } from '@/lib/platform.js';
import { PluginReceipt, type Receipt } from './PluginReceipt.js';
import { isPluginSubject } from '../../../../../server/src/domain/plugin-subjects.js';

type Tool = {
  name: string;
  label: string;
  kind: string | null;
  fingerprint: string | null;
  inputs: { name: string; type: string; required: boolean }[];
  fixed: Record<string, unknown>;
  text: boolean;
  fields: string[];
  openBase?: string;
};
type Catalog = {
  definitions: { id: string; label: string; endpoint: string; accounts: string[] }[];
  accounts: { id: string; provider: string; account: string; active: boolean }[];
  grants: {
    id: string;
    title: string;
    subject: string;
    tool: string;
    argsJson: string;
    active: boolean;
    connectionId: string;
  }[];
  calls: { id: string; status: string; grantId: string }[];
  subjects: string[];
};
const root = '/api/plugins';
const post = (body: unknown = {}) => ({ method: 'POST', body: json(body) });
export function PluginWorkbench() {
  const { t } = useTranslation('workspace');
  const [state, setState] = useState<Catalog>();
  const [selection, setSelection] = useState('');
  const [discovery, setDiscovery] = useState<{ id: string; version: string; tools: Tool[] }>();
  const [receipt, setReceipt] = useState<Receipt>();
  const [history, setHistory] = useState<{ id: string; items: Catalog['calls']; nextCursor: string | null }>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const pendingKeys = useRef(new Map<string, string>());
  const refresh = async () => {
    setState(await api<Catalog>(root));
    setHistory(undefined);
  };
  useEffect(() => {
    void refresh().catch((e) => setError(e.message));
  }, []);
  const act = async (fn: () => Promise<unknown>) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      await fn();
      await refresh();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : t('plugins.error'));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const options =
    state?.definitions.flatMap((d) =>
      d.accounts.map((account) => ({
        id: d.id + '/' + account,
        provider: d.id,
        account,
        label: d.label + ' · ' + account,
        endpoint: d.endpoint,
      })),
    ) ?? [];
  const selected = options.find((o) => o.id === selection) ?? options[0];
  const current = state?.accounts.find((a) => a.provider === selected?.provider && a.account === selected?.account);
  const grants = state?.grants.filter((g) => g.connectionId === current?.id && isPluginSubject(g.subject)) ?? [];
  const loadPage = async () => {
    if (!current) return;
    try {
      const cursor = history?.id === current.id ? history.nextCursor : null;
      const page = await api<{ items: Catalog['calls']; nextCursor: string | null }>(
        root + '/connections/' + current.id + '/calls' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
      );
      setHistory({
        id: current.id,
        items: [...(cursor && history ? history.items : []), ...page.items],
        nextCursor: page.nextCursor,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : t('plugins.error'));
    }
  };
  return (
    <Surface tone="sheet" className="space-y-3 p-4">
      <h2 className="text-lg font-semibold">{t('plugins.title')}</h2>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <label className="grid gap-1">
        {t('plugins.account')}
        <NativeSelect
          value={selected?.id ?? ''}
          disabled={busy}
          onChange={(e) => {
            setSelection(e.target.value);
            setDiscovery(undefined);
            setReceipt(undefined);
            setError('');
          }}
        >
          {options.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </NativeSelect>
      </label>
      {selected && <p className="break-all text-sm text-muted-foreground">{selected.endpoint}</p>}
      <div className="flex flex-wrap gap-2">
        {selected && !current?.active && (
          <Button
            disabled={busy}
            onClick={() =>
              void act(() =>
                api(root + '/connections', post({ provider: selected.provider, account: selected.account })),
              )
            }
          >
            {t('plugins.connect')}
          </Button>
        )}
        {current?.active && (
          <>
            <Button
              disabled={busy}
              onClick={() =>
                void act(async () =>
                  setDiscovery({
                    id: current.id,
                    ...(await api<{ version: string; tools: Tool[] }>(
                      root + '/connections/' + current.id + '/discover',
                      post(),
                    )),
                  }),
                )
              }
            >
              {t('plugins.discover')}
            </Button>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await api(root + '/connections/' + current.id, { method: 'DELETE' });
                  setReceipt(undefined);
                  setDiscovery(undefined);
                })
              }
            >
              {t('plugins.disable')}
            </Button>
          </>
        )}
      </div>
      {current?.active && discovery?.id === current.id && state && (
        <GrantForm
          key={current.id + discovery.tools.map((x) => x.fingerprint).join(',')}
          tools={discovery.tools}
          version={discovery.version}
          subjects={state.subjects.filter(isPluginSubject)}
          busy={busy}
          saveError={error}
          save={(body) => act(() => api(root + '/connections/' + current.id + '/grants', post(body)))}
        />
      )}
      {grants
        .filter((g) => g.active && current?.active)
        .map((g) => (
          <div key={g.id} className="space-y-1 border-t pt-2">
            <p>
              {g.title} · {g.tool} · {t('plugins.subjects.' + g.subject, { defaultValue: g.subject })}
            </p>
            <code className="break-all">{g.argsJson}</code>
            <div className="flex flex-wrap gap-2">
              {g.subject === 'workbench' && (
                <Button
                  disabled={busy}
                  onClick={() =>
                    void act(async () => {
                      const requestId = pendingKeys.current.get(g.id) ?? crypto.randomUUID();
                      pendingKeys.current.set(g.id, requestId);
                      const r = await api<Receipt>(root + '/grants/' + g.id + '/calls', post({ requestId }));
                      pendingKeys.current.delete(g.id);
                      setReceipt(r);
                    })
                  }
                >
                  {t('plugins.run')}
                </Button>
              )}
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    await api(root + '/grants/' + g.id, { method: 'DELETE' });
                    setReceipt(undefined);
                  })
                }
              >
                {t('plugins.revoke')}
              </Button>
            </div>
          </div>
        ))}
      {(history && history.id === current?.id
        ? history.items
        : state?.calls
      )?.filter((c) => grants.some((g) => g.id === c.grantId)).map((c) => (
        <Button
          key={c.id}
          variant="row"
          size="bare"
          className="block"
          onClick={() => setReceipt({ id: c.id, status: c.status })}
        >
          {grants.find((g) => g.id === c.grantId)?.title} · {t('plugins.states.' + c.status)} · {c.id.slice(0, 8)}
        </Button>
      ))}
      {current && (!history || history.id !== current.id || history.nextCursor) && (
        <Button variant="outline" onClick={() => void loadPage()}>
          {t(history?.id === current.id ? 'plugins.more' : 'plugins.history')}
        </Button>
      )}
      {receipt && <PluginReceipt key={receipt.id} id={receipt.id} initial={receipt} />}
    </Surface>
  );
}

function GrantForm({
  tools,
  version,
  subjects,
  busy,
  saveError,
  save,
}: {
  tools: Tool[];
  version: string;
  subjects: string[];
  busy: boolean;
  saveError: string;
  save: (body: unknown) => Promise<boolean>;
}) {
  const { t } = useTranslation('workspace');
  const [name, setName] = useState('');
  const [title, setTitle] = useState('');
  const [subject, setSubject] = useState('workbench');
  const [share, setShare] = useState(false);
  const [choices, setChoices] = useState('');
  const [values, setValues] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [review, setReview] = useState<Record<string, unknown>>();
  const tool = tools.find((x) => x.name === name);
  function prepare() {
    try {
      const parsed: Record<string, unknown> = {};
      for (const input of tool?.inputs ?? []) {
        const value = values[input.name];
        if (!value) {
          if (input.required) throw new Error();
          continue;
        }
        parsed[input.name] = input.type === 'string' ? value : JSON.parse(value);
      }
      const alternatives =
        subject !== 'workbench' && tool?.kind !== 'generate' && choices.trim() ? JSON.parse(choices) : [];
      if (!Array.isArray(alternatives)) throw new Error();
      setReview({
        choices: alternatives,
        requestId: crypto.randomUUID(),
        title: title.trim() || tool?.label || name,
        tool: name,
        fingerprint: tool?.fingerprint,
        subject,
        share: subject !== 'workbench' && share,
        args: parsed,
        confirmCompute: tool?.kind === 'generate',
      });
      setError('');
    } catch {
      setError(t('plugins.invalid'));
    }
  }
  return (
    <div className="grid gap-2">
      <label>
        {t('plugins.tool')} · MCP {version}
        <NativeSelect
          className="block w-full"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setValues({});
            setChoices('');
            setError('');
          }}
        >
          <option value="">{t('plugins.select')}</option>
          {tools.map((x) => (
            <option key={x.name} value={x.name} disabled={!x.fingerprint}>
              {x.label} · {t('plugins.kinds.' + (x.kind ?? 'unreviewed'))}
            </option>
          ))}
        </NativeSelect>
      </label>
      {tool && (
        <>
          <label>
            {t('plugins.titleField')}
            <Input value={title} placeholder={tool.label} onChange={(e) => setTitle(e.target.value)} />
          </label>
          {tool.inputs.map((input) => (
            <label key={input.name}>
              {input.name}
              {input.required ? ' *' : ''}
              {['object', 'array'].includes(input.type) ? (
                <Textarea
                  aria-label={input.name}
                  value={values[input.name] ?? ''}
                  onChange={(e) => setValues({ ...values, [input.name]: e.target.value })}
                />
              ) : input.type === 'boolean' ? (
                <NativeSelect
                  aria-label={input.name}
                  value={values[input.name] ?? ''}
                  onChange={(e) => setValues({ ...values, [input.name]: e.target.value })}
                >
                  <option value="">—</option>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </NativeSelect>
              ) : (
                <Input
                  aria-label={input.name}
                  type={['integer', 'number'].includes(input.type) ? 'number' : 'text'}
                  value={values[input.name] ?? ''}
                  onChange={(e) => setValues({ ...values, [input.name]: e.target.value })}
                />
              )}
            </label>
          ))}
          <label>
            {t('plugins.subject')}
            <NativeSelect value={subject} onChange={(e) => setSubject(e.target.value)}>
              {subjects.map((s) => (
                <option key={s} value={s}>
                  {t('plugins.subjects.' + s, { defaultValue: s })}
                </option>
              ))}
            </NativeSelect>
          </label>
          {subject !== 'workbench' && tool.kind !== 'generate' && (
            <label>
              {t('plugins.choices')}
              <Textarea value={choices} placeholder="[{}]" onChange={(e) => setChoices(e.target.value)} />
            </label>
          )}
          {subject !== 'workbench' && (
            <label>
              <Checkbox checked={share} onChange={(e) => setShare(e.target.checked)} /> {t('plugins.share')}
            </label>
          )}
          <p className="text-sm">
            {t('plugins.fields')} {tool.fields.join(', ') || (tool.text ? t('plugins.kinds.content') : '—')}{' '}
            {tool.openBase}
          </p>
          {error && <p role="alert">{error}</p>}
          <Button disabled={busy} onClick={prepare}>
            {t('plugins.approve')}
          </Button>
        </>
      )}
      {review && (
        <ConfirmDialog
          tone="default"
          title={t(tool?.kind === 'generate' ? 'plugins.compute' : 'plugins.approve')}
          itemName={String(review.title)}
          description={t('plugins.confirm', {
            tool: name,
            subject: t('plugins.subjects.' + subject, { defaultValue: subject }),
            args: JSON.stringify(
              [review.args, ...(review.choices as object[])].map((args) => ({ ...(args as object), ...tool?.fixed })),
            ),
            share: review.share ? t('plugins.yes') : t('plugins.no'),
          })}
          confirmLabel={t('plugins.confirmAction')}
          busy={busy}
          onCancel={() => setReview(undefined)}
          onConfirm={() => {
            void save(review).then((saved) => {
              if (saved) setReview(undefined);
            });
          }}
        >
          {tool?.openBase && (
            <p className="break-all text-sm">
              {t('plugins.open', { host: new URL(tool.openBase).host })} · {tool.openBase}
            </p>
          )}
          {saveError && <p role="alert">{saveError}</p>}
        </ConfirmDialog>
      )}
    </div>
  );
}
