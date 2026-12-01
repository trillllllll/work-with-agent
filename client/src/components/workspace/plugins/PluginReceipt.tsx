import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '@/lib/api.js';
import { json } from '@/lib/platform.js';
import { Button } from '@/components/ui/button.js';
import { Surface } from '@/components/ui/surface.js';
import { ConfirmDialog } from '@/components/dialogs/ConfirmDialog.js';

type Artifact = { id: string; name: string; mime: string; version: string; open?: string };
export type Receipt = {
  id: string;
  status: string;
  title?: string;
  tool?: string;
  subject?: string;
  provider?: string;
  account?: string;
  protocolVersion?: string;
  messageId?: string;
  job?: boolean;
  pollMs?: number;
  canCancel?: boolean;
  canPreview?: boolean;
  artifacts?: Artifact[];
  data?: unknown;
};
export function PluginReceipt({ id, initial }: { id: string; initial?: Receipt }) {
  const { t } = useTranslation('workspace');
  const [row, setRow] = useState<Receipt>();
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [cancelBusy, setCancelBusy] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async (refresh = false) => {
      try {
        const next = await api<Receipt>(
          `/api/plugins/calls/${id}${refresh ? '/refresh' : ''}`,
          refresh ? { method: 'POST' } : {},
        );
        if (!live) return;
        setError('');
        setRow({ ...next, data: next.data ?? initial?.data });
        if (next.job && !['completed', 'cancelled', 'failed'].includes(next.status))
          timer = setTimeout(() => void poll(true), Math.min(2147483647, Math.max(next.pollMs ?? 0, 4000)));
      } catch (e) {
        if (live) {
          setRow(undefined);
          setError(e instanceof Error ? e.message : t('plugins.error'));
        }
      }
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [id, initial, attempt, t]);
  const cancel = async () => {
    setCancelBusy(true);
    try {
      await api(`/api/plugins/calls/${id}/cancel`, { method: 'POST' });
      setAttempt((v) => v + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('plugins.error'));
    } finally {
      setCancelBusy(false);
      setConfirm(false);
    }
  };
  return (
    <Surface tone="sheet" className="space-y-2 p-3" aria-live="polite">
      {error && <p role="alert">{error}</p>}
      {row && (
        <>
          <h3 className="font-medium">
            {row.title} · {t('plugins.states.' + row.status)}
          </h3>
          <p className="text-sm text-muted-foreground">
            {row.provider} / {row.account} · {row.tool} ·{' '}
            {row.subject && t('plugins.subjects.' + row.subject, { defaultValue: row.subject })} · {id}
          </p>
          {row.messageId && <p className="break-all text-sm">{t('plugins.originMessage', { id: row.messageId })}</p>}
          {row.canPreview && (
            <Button
              variant="outline"
              onClick={async () => {
                try {
                  const result = await api<Receipt>(`/api/plugins/calls/${id}/preview`, {
                    method: 'POST',
                    body: json({ requestId: crypto.randomUUID() }),
                  });
                  setRow({ ...row, data: result.data });
                  setError(result.status === 'completed' ? '' : t('plugins.states.' + result.status));
                } catch (e) {
                  setRow(undefined);
                  setError(e instanceof Error ? e.message : t('plugins.error'));
                }
              }}
            >
              {t('plugins.preview')}
            </Button>
          )}
          {row.data !== undefined && (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words">
              {JSON.stringify(row.data, null, 2)}
            </pre>
          )}
          {row.artifacts?.map((a) => (
            <p key={a.id}>
              {a.name} · {a.id} · {a.mime} · {a.version}
              {a.open && (
                <>
                  {' '}
                  ·{' '}
                  <a
                    className="underline"
                    href={a.open}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                  >
                    {t('plugins.open', { host: new URL(a.open).host })}
                  </a>
                </>
              )}
            </p>
          ))}
          {row.job && ['working', 'unknown'].includes(row.status) && row.canCancel && (
            <Button variant="outline" onClick={() => setConfirm(true)}>
              {t('plugins.cancel')}
            </Button>
          )}
        </>
      )}
      {error && (
        <Button variant="outline" onClick={() => setAttempt((v) => v + 1)}>
          {t('plugins.retry')}
        </Button>
      )}
      {confirm && (
        <ConfirmDialog
          title={t('plugins.cancel')}
          description={t('plugins.cancelHint')}
          itemName={row?.title ?? id}
          confirmLabel={t('plugins.cancel')}
          busy={cancelBusy}
          onCancel={() => setConfirm(false)}
          onConfirm={() => void cancel()}
        />
      )}
    </Surface>
  );
}
