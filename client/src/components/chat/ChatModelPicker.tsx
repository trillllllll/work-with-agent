import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from 'sonner';
import { ModelPicker } from '@/components/settings/ModelPicker.js';
import { Button } from '@/components/ui/button.js';
import { api, type Settings } from '@/lib/api.js';

type ChatModelPickerProps = {
  settings?: Settings;
  disabled?: boolean;
  subscriptionProfileId?: string | null;
  onSubscriptionPick: (id: string) => void;
};

export function ChatModelPicker({ settings, disabled, subscriptionProfileId, onSubscriptionPick }: ChatModelPickerProps) {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const profiles = settings?.profiles ?? [];
  const active = profiles.find((profile) => profile.id === settings?.activeProfileId) ?? profiles.find(profile => profile.source !== 'kimi-code');
  const subscriptions = profiles.filter(profile => profile.source === 'kimi-code');
  const selected = subscriptions.find(profile => profile.id === subscriptionProfileId);
  const needsChoice = subscriptionProfileId === null;
  const label = needsChoice ? t('settings:modelSettings.chooseProfile') : subscriptionProfileId
    ? selected ? `${selected.name} · ${selected.model}` : t('settings:modelSettings.selectionMissing')
    : settings?.model || active?.model || t('settings:modelSettings.chooseProfile');
  const switchModel = useMutation({
    mutationFn: (model: string) => api<Settings>(`/api/settings/profiles/${active!.id}`, { method: 'PATCH', body: JSON.stringify({ model }) }),
    onSuccess: (data, model) => {
      queryClient.setQueryData(['settings'], data);
      toast.success(t('settings:modelSettings.modelSwitched', { model }));
    },
    onError: (error: Error) => toast.error(error.message),
  });
  if (!active && !subscriptions.length && !subscriptionProfileId) return <span className="truncate px-2">{settings?.model || t('status.noModel')}</span>;
  return <ModelPicker side="top" baseUrl={active?.baseUrl} profileId={active?.id} value={settings?.model ?? active?.model ?? ''}
    showCatalog={Boolean(active && !subscriptionProfileId && !needsChoice)}
    profileOptions={needsChoice || subscriptions.length || subscriptionProfileId ? close => (
      <div className="space-y-1 p-2" role="group" aria-label={t('settings:modelSettings.source')}>
        <Button type="button" variant="row" disabled={!active || (!subscriptionProfileId && !needsChoice)} onClick={() => { onSubscriptionPick(''); close(); }}>
          {t('settings:modelSettings.generic')} · {active?.model || t('status.noModel')}
        </Button>
        {subscriptions.map(profile => <Button key={profile.id} type="button" variant="row" aria-pressed={profile.id === subscriptionProfileId} onClick={() => { onSubscriptionPick(profile.id); close(); }}>
          {t('settings:modelSettings.subscription')} · {profile.name} · {profile.model}
        </Button>)}
      </div>
    ) : undefined} onPick={(model) => switchModel.mutate(model)}>
    <Button type="button" variant="plain" size="bare" className="assistant-context-trigger min-w-0 max-w-full" data-testid="assistant-model-trigger" disabled={disabled || switchModel.isPending} title={t('chatPanel.switchModel')} aria-label={t('chatPanel.switchModel')}>
      <span className="min-w-0 truncate">{label}</span>
      <ChevronDown className="size-3 shrink-0" />
    </Button>
  </ModelPicker>;
}
