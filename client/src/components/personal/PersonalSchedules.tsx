import { useId, useRef, useState, type RefObject } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { intlLocale } from '@/i18n/index.js';
import { api, ApiError } from '@/lib/api.js';
import { ConversationSheet } from '@/components/chat/ConversationParts.js';
import { Button } from '@/components/ui/button.js';
import { Input } from '@/components/ui/input.js';
import { NativeSelect } from '@/components/ui/native-select.js';
import { Surface } from '@/components/ui/surface.js';
import { Textarea } from '@/components/ui/textarea.js';
import { contractPost, personalPath, scheduleInput, type Schedule, type ScheduleInput, type ScheduleIntent } from './personal-contract.js';

export function PersonalSchedules({ line, close, returnFocus }: {
  line: string;
  close: () => void;
  returnFocus: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation('chat');
  const repeatId = useId();
  const p = (key: string) => t('personal.schedule.' + key);
  const [firstAt, setFirstAt] = useState('');
  const [kind, setKind] = useState<ScheduleIntent['kind']>('remind');
  const [content, setContent] = useState('');
  const [unit, setUnit] = useState<NonNullable<ScheduleInput['repeat']>['unit'] | ''>('');
  const [step, setStep] = useState(1);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const pending = useRef<{ input: string; requestKey: string } | undefined>(undefined);
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const formatTime = (at: string) => new Date(at).toLocaleString(intlLocale(), { timeZone });
  const input = scheduleInput(firstAt, timeZone, unit, step, kind, content);
  const query = useQuery({
    queryKey: ['personal', line, 'schedules'],
    networkMode: 'always',
    queryFn: () => api<Schedule[]>(personalPath('/schedules', line), { cache: 'no-store' }),
    refetchInterval: 3500,
  });
  async function perform(write: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await write();
    } catch (e) {
      setError(e instanceof ApiError && e.code === 'PERSONAL_STATE_CHANGED'
        ? t('personal.stateChanged') : String(e instanceof Error ? e.message : e));
    } finally {
      await query.refetch();
      inFlight.current = false;
      setBusy(false);
    }
  }
  function create(input: ScheduleInput) {
    void perform(async () => {
      const json = JSON.stringify(input);
      if (pending.current?.input !== json) pending.current = { input: json, requestKey: crypto.randomUUID() };
      try {
        await api(personalPath('/schedules', line), contractPost({ ...input, requestKey: pending.current.requestKey }, true));
      } catch (e) {
        if (e instanceof ApiError && e.status && e.status < 500) pending.current = undefined;
        throw e;
      }
      pending.current = undefined;
      setContent('');
    });
  }

  return (
    <ConversationSheet title={p('title')} onClose={close} returnFocus={returnFocus}>
      <div className="grid gap-4 overflow-y-auto px-4 pb-4">
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (input) create(input); }}>
          <label className="grid gap-1">
            {p('intent')}
            <NativeSelect disabled={busy} value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
              <option value="remind">{p('remind')}</option>
              <option value="check">{p('check')}</option>
            </NativeSelect>
          </label>
          <label className="grid gap-1">
            {p('content')}
            <Textarea disabled={busy} value={content} maxLength={2000} onChange={(event) => setContent(event.target.value)} />
          </label>
          <label className="grid gap-1">
            {p('firstAt')}
            <Input disabled={busy} type="datetime-local" value={firstAt} onChange={(event) => setFirstAt(event.target.value)} />
            <span className="text-xs text-muted-foreground">{t('personal.schedule.inZone', { timeZone })}</span>
          </label>
          <div className="grid gap-1">
            <label htmlFor={repeatId}>{p('repeat')}</label>
            <NativeSelect id={repeatId} disabled={busy} value={unit} onChange={(event) => setUnit(event.target.value as typeof unit)}>
              <option value="">{p('once')}</option>
              <option value="day">{p('day')}</option>
              <option value="week">{p('week')}</option>
              <option value="month">{p('month')}</option>
            </NativeSelect>
          </div>
          {unit && <label className="grid gap-1">
            {p('step')}
            <Input disabled={busy} type="number" min={1} max={365} value={Number.isFinite(step) ? step : ''} onChange={(event) => setStep(event.target.valueAsNumber)} />
          </label>}
          <Button type="submit" className="min-h-11" disabled={!input || busy}>{p('create')}</Button>
        </form>
        {(error || query.error) && <p role="alert">{error || query.error?.message}</p>}
        <div className="grid gap-2">
          {query.data?.length === 0 && <p className="text-muted-foreground">{p('empty')}</p>}
          {query.data?.map((item) => (
            <Surface as="article" tone="row" className="grid min-w-0 gap-2 break-words p-3" key={item.id}>
              <p>{item.intent.kind === 'remind' ? item.intent.text : item.intent.question}</p>
              <p className="text-xs text-muted-foreground">
                {p(item.status)} · {item.repeat
                  ? t(`personal.schedule.every.${item.repeat.unit}`, { count: item.repeat.step }) : p('once')}
                {item.nextDueAt && ' · ' + t('personal.schedule.next', { time: formatTime(item.nextDueAt) })}
              </p>
              {item.status === 'active' && <Button type="button" variant="outline" className="min-h-11 justify-self-start"
                disabled={busy} onClick={() => void perform(async () => {
                  await api(personalPath('/schedules/' + encodeURIComponent(item.id) + '/cancel', line),
                    contractPost({ expectedRevision: item.revision }, true));
                })}>{p('cancel')}</Button>}
            </Surface>
          ))}
        </div>
      </div>
    </ConversationSheet>
  );
}
