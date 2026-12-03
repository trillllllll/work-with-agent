import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import i18n from '@/i18n/index.js';
import type { Settings } from '@/lib/api.js';
import { ChatModelPicker } from './ChatModelPicker.js';

const settings = {
  baseUrl: 'https://global.example.invalid/v1', model: 'global-model', apiKeyConfigured: true, apiKeyMasked: 'syn...ture', activeProfileId: 'global',
  profiles: [
    { id: 'global', name: 'Global synthetic', baseUrl: 'https://global.example.invalid/v1', model: 'global-model', contextWindow: null, apiKeyConfigured: true, apiKeyMasked: 'syn...ture' },
    { id: 'kimi', source: 'kimi-code' as const, name: 'Kimi synthetic', baseUrl: 'https://api.kimi.com/coding/v1', model: 'k3', contextWindow: null, apiKeyConfigured: true, apiKeyMasked: 'sk-...ture' },
  ],
  identityModels: {
    work: { model: 'global-model' },
    study: { model: 'study-override' },
  },
} satisfies Settings;

function render(identityId: 'work' | 'study', subscriptionProfileId: string | null, value: Settings = settings) {
  return renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}>
    <ChatModelPicker settings={value} identityId={identityId} subscriptionProfileId={subscriptionProfileId} onSubscriptionPick={() => {}} />
  </QueryClientProvider>);
}

describe('chat next-turn model status', () => {
  beforeEach(async () => { await i18n.changeLanguage('zh-CN'); });

  it('uses the server-resolved identity override instead of presenting the global default as the study model', () => {
    const html = render('study', '');
    expect(html).toContain('下一条会用');
    expect(html).toContain('study-override');
    expect(html).not.toContain('>global-model<');
  });

  it('shows an explicit subscription and requires a fresh choice after its turn resets', () => {
    const selected = render('work', 'kimi');
    expect(selected).toContain('下一条会用');
    expect(selected).toContain('Kimi synthetic');
    expect(selected).toContain('k3');
    const reset = render('work', null);
    expect(reset).toContain('下一条会用');
    expect(reset).toContain('选择本次模型');
    expect(reset).not.toContain('Kimi synthetic · k3');
  });

  it('does not claim that an unavailable global default will be used', () => {
    const unavailable = { ...settings, identityModels: { work: null, study: null } };
    const html = render('work', '', unavailable);
    expect(html).toContain('下一条会用');
    expect(html).toContain('没有可用模型');
  });
});
