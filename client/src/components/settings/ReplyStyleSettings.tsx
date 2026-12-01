import { useId, useState } from 'react';
import { Tabs } from 'radix-ui';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { api } from '@/lib/api.js';
import { Button } from '@/components/ui/button.js';
import { Label } from '@/components/ui/label.js';
import { Textarea } from '@/components/ui/textarea.js';
import { Skeleton } from '@/components/ui/skeleton.js';
import { SettingsLoadError } from './ModelSettings.js';

type ReplyStyle = { replyStyle: string; defaultReplyStyle: string };
const identities = ['work', 'study'] as const;
type Identity = (typeof identities)[number];
const identityLabels = { work: 'chat:chatPanel.identityWork', study: 'chat:chatPanel.identityStudy' } as const;

export function ReplyStyleSettings() {
  const { t } = useTranslation(['settings', 'chat']);
  const titleId = useId();
  return <section aria-labelledby={titleId}>
    <h3 id={titleId} className="text-lg font-semibold">{t('replyStyle.title')}</h3>
    <p className="mt-1.5 text-[13px] leading-relaxed text-muted-foreground">{t('replyStyle.description')}</p>
    <Tabs.Root defaultValue="work" className="mt-4">
      <Tabs.List aria-labelledby={titleId} className="flex flex-wrap gap-1">
        {identities.map(id => <Tabs.Trigger key={id} value={id} asChild>
          <Button variant="tab" className="min-h-11">{t(identityLabels[id])}</Button>
        </Tabs.Trigger>)}
      </Tabs.List>
      {identities.map(id => <Tabs.Content key={id} value={id} forceMount className="mt-3 data-[state=inactive]:hidden">
        <ReplyStyleEditor identity={id} />
      </Tabs.Content>)}
    </Tabs.Root>
  </section>;
}

function ReplyStyleEditor({ identity }: { identity: Identity }) {
  const { t } = useTranslation(['settings', 'chat']);
  const client = useQueryClient();
  const fieldId = useId();
  const queryKey = ['reply-style-settings', identity];
  const path = `/api/settings/reply-style/${identity}`;
  const query = useQuery({ queryKey, queryFn: ({ signal }) => api<ReplyStyle>(path, { signal }) });
  const [draft, setDraft] = useState<string>();
  const save = useMutation({
    mutationFn: (replyStyle: string) => api<ReplyStyle>(path, { method: 'PATCH', body: JSON.stringify({ replyStyle }) }),
    onSuccess: async (data, submittedStyle) => {
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, data);
      // An edit can land after submit, before the pending state disables the field.
      setDraft(current => current === submittedStyle ? undefined : current);
      toast.success(t('replyStyle.saved', { assistant: t(identityLabels[identity]) }));
    },
    onError: (error) => toast.error(error.message),
  });

  if (query.isError && !query.data) return <SettingsLoadError error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <Skeleton className="h-24 w-full" />;
  const { replyStyle, defaultReplyStyle } = query.data;
  const value = draft ?? replyStyle;
  return <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); save.mutate(value); }}>
    <Label htmlFor={fieldId}>{t('replyStyle.label')}</Label>
    <Textarea id={fieldId} aria-describedby={`${fieldId}-hint`} rows={3} maxLength={1000} value={value} disabled={save.isPending} onChange={(event) => setDraft(event.target.value)} />
    <p id={`${fieldId}-hint`} className="text-xs text-muted-foreground">{t('replyStyle.hint')}</p>
    <div className="flex flex-wrap gap-2">
      <Button type="submit" className="min-h-11" disabled={save.isPending}>{save.isPending ? t('replyStyle.saving') : t('replyStyle.save')}</Button>
      <Button type="button" variant="outline" className="min-h-11" disabled={save.isPending} onClick={() => setDraft(defaultReplyStyle)}>{t('replyStyle.restoreDefault')}</Button>
    </div>
  </form>;
}
