import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { toast } from 'sonner';
import { ModelPicker } from '@/components/settings/ModelPicker.js';
import { Button } from '@/components/ui/button.js';
import { api, type Settings } from '@/lib/api.js';
import { cn } from 'cn';

type ChatModelPickerProps = {
  settings?: Settings;
  identityId: 'work' | 'study';
  disabled?: boolean;
  subscriptionProfileId?: string | null;
  onSubscriptionPick: (id: string) => void;
};

type ModelStatusState = {
  /** The server settings (and therefore the saved selection) are still loading. */
  loading?: boolean;
  /** The last settings read failed and nothing cached can resolve the saved selection. */
  loadFailed?: boolean;
  /** The explicit choice could not be saved, so sending stays blocked. */
  selectionError?: string;
};

export function chatNextModelStatus(settings: Settings | undefined, identityId: 'work' | 'study', subscriptionProfileId: string | null | undefined, t: TFunction, state: ModelStatusState = {}) {
  const selected = settings?.profiles?.find(profile => profile.source === 'kimi-code' && profile.id === subscriptionProfileId);
  const needsChoice = subscriptionProfileId === null;
  const resolved = settings?.identityModels ? settings.identityModels[identityId] : identityId === 'work' && settings?.model && settings.baseUrl && settings.apiKeyConfigured ? { model: settings.model } : null;
  const genericTarget = resolved ? `${t('settings:modelSettings.generic')} · ${resolved.model}` : t('settings:modelSettings.noUsableModel');
  if (state.loadFailed) return { label: t('settings:modelSettings.selectionLoadFailed'), resolved, genericTarget };
  if (state.loading) return { label: t('settings:modelSettings.selectionLoading'), resolved, genericTarget };
  if (state.selectionError) return { label: t('settings:modelSettings.selectionSaveFailed'), resolved, genericTarget };
  const target = needsChoice ? t('settings:modelSettings.chooseProfile') : subscriptionProfileId
    ? selected ? `${t('settings:modelSettings.subscription')} · ${selected.name} · ${selected.model}` : t('settings:modelSettings.selectionMissing')
    : genericTarget;
  return { label: t('settings:modelSettings.nextModel', { target }), resolved, genericTarget };
}

export function ChatModelPicker({ settings, identityId, disabled, subscriptionProfileId, onSubscriptionPick }: ChatModelPickerProps) {
  const { t } = useTranslation('chat');
  const queryClient = useQueryClient();
  const profiles = settings?.profiles ?? [];
  const active = profiles.find((profile) => profile.id === settings?.activeProfileId) ?? profiles.find(profile => profile.source !== 'kimi-code');
  const subscriptions = profiles.filter(profile => profile.source === 'kimi-code');
  const { label, resolved, genericTarget } = chatNextModelStatus(settings, identityId, subscriptionProfileId, t);
  const genericSelected = Boolean(resolved && subscriptionProfileId !== null && !subscriptionProfileId);
  const switchModel = useMutation({
    mutationFn: (model: string) => api<Settings>(`/api/settings/profiles/${active!.id}`, { method: 'PATCH', body: JSON.stringify({ model }) }),
    onSuccess: (data, model) => {
      queryClient.setQueryData(['settings'], data);
      toast.success(t('settings:modelSettings.modelSwitched', { model }));
    },
    onError: (error: Error) => toast.error(error.message),
  });
  const optionClass = 'h-auto min-h-9 w-full min-w-0 justify-start whitespace-normal text-left';
  if (!active && !subscriptions.length && !subscriptionProfileId) return <span className="min-w-0 break-words px-2">{label}</span>;
  return <ModelPicker side="top" baseUrl={identityId === 'work' ? active?.baseUrl : undefined} profileId={identityId === 'work' ? active?.id : undefined} value={identityId === 'work' ? resolved?.model ?? '' : ''}
    showCatalog={Boolean(identityId === 'work' && active && genericSelected)}
    profileOptions={close => (
      <div className="space-y-1 p-2" role="group" aria-label={t('settings:modelSettings.source')}>
        <Button type="button" variant="row" className={optionClass} aria-pressed={genericSelected} disabled={!resolved} onClick={() => { onSubscriptionPick(''); close(); }}>
          <Check className={cn('size-3.5 shrink-0', genericSelected ? 'text-primary' : 'invisible')} aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">{genericTarget}</span>
        </Button>
        {subscriptions.map(profile => {
          const current = profile.id === subscriptionProfileId;
          return <Button key={profile.id} type="button" variant="row" className={optionClass} aria-pressed={current} onClick={() => { onSubscriptionPick(profile.id); close(); }}>
            <Check className={cn('size-3.5 shrink-0', current ? 'text-primary' : 'invisible')} aria-hidden="true" />
            <span className="min-w-0 flex-1 break-words">{t('settings:modelSettings.subscription')} · {profile.name} · {profile.model}</span>
          </Button>;
        })}
      </div>
    )} onPick={(model) => switchModel.mutate(model)}>
    <Button type="button" variant="plain" size="bare" className="assistant-context-trigger min-w-0 max-w-full" data-testid="assistant-model-trigger" disabled={disabled || switchModel.isPending} title={label} aria-label={t('chatPanel.switchModel')}>
      <span className="min-w-0 whitespace-normal break-words text-left">{label}</span>
      <ChevronDown className="size-3 shrink-0" />
    </Button>
  </ModelPicker>;
}
