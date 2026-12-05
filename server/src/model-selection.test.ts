import request from './test-auth.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from './app.js';
import { prisma } from './services.js';

const nowIso = new Date().toISOString();
const fakeKey = 'sk-kimi-synthetic-selection';
const genericKey = 'synthetic-generic-selection-key';
const chatOk = () => new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '连接成功' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });

async function createProfiles() {
  const generic = await request(app).post('/api/settings/profiles').send({ name: 'Synthetic generic', baseUrl: 'https://generic.example.invalid/v1', model: 'generic-model', apiKey: genericKey });
  expect(generic.status).toBe(200);
  const subscription = await request(app).post('/api/settings/profiles').send({ source: 'kimi-code', name: 'Synthetic Kimi', baseUrl: 'https://api.kimi.ai/coding/v1', model: 'kimi-for-coding', apiKey: fakeKey });
  expect(subscription.status).toBe(200);
  return {
    genericId: generic.body.data.profiles.find((profile: { id: string }) => profile.id === generic.body.data.activeProfileId).id as string,
    subscriptionId: subscription.body.data.profiles.find((profile: { source?: string }) => profile.source === 'kimi-code').id as string,
  };
}

const saveSelection = (identity: 'work' | 'study', body: Record<string, unknown>) => request(app).put(`/api/settings/model-selection/${identity}`).send(body);

describe('assistant model selection', () => {
  beforeEach(async () => {
    await prisma.appSetting.deleteMany();
    vi.stubGlobal('fetch', vi.fn(async () => chatOk()));
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    await prisma.appSetting.deleteMany();
  });

  it('saves work and study choices independently and publishes no API key', async () => {
    const { subscriptionId, genericId } = await createProfiles();
    const initial = await request(app).get('/api/settings');
    expect(initial.body.data.modelSelections).toEqual({ work: null, study: null });

    const study = await saveSelection('study', { source: 'kimi-code', profileId: subscriptionId });
    expect(study.status).toBe(200);
    expect(study.body.data.modelSelections).toEqual({ work: null, study: { source: 'kimi-code', profileId: subscriptionId } });
    expect(study.text).not.toContain(fakeKey);
    expect(study.text).not.toContain(genericKey);

    const work = await saveSelection('work', { source: 'kimi-code', profileId: subscriptionId });
    expect(work.body.data.modelSelections).toEqual({
      work: { source: 'kimi-code', profileId: subscriptionId },
      study: { source: 'kimi-code', profileId: subscriptionId },
    });
    const generic = await saveSelection('work', { source: 'api' });
    expect(generic.body.data.modelSelections).toEqual({
      work: { source: 'api' },
      study: { source: 'kimi-code', profileId: subscriptionId },
    });

    const stored = await prisma.appSetting.findUniqueOrThrow({ where: { id: 'default' } });
    expect(stored.assistantIdentityJson).not.toContain(fakeKey);
    expect(stored.assistantIdentityJson).not.toContain(genericKey);
    expect(JSON.parse(stored.assistantIdentityJson)).toMatchObject({
      work: { modelSelection: { source: 'api' } },
      study: { modelSelection: { source: 'kimi-code', profileId: subscriptionId } },
    });
    // The generic default is not changed by a per-identity selection.
    expect(stored.openaiModel).toBe('generic-model');
    expect(stored.activeModelProfileId).toBe(genericId);
  });

  it('keeps legacy identity overrides and refuses deleted or wrong-source subscriptions', async () => {
    const { subscriptionId, genericId } = await createProfiles();
    await prisma.appSetting.update({ where: { id: 'default' }, data: { assistantIdentityJson: JSON.stringify({ study: { model: 'study-override', apiKey: 'study-key-5678' } }) } });

    const saved = await saveSelection('study', { source: 'kimi-code', profileId: subscriptionId });
    expect(saved.status).toBe(200);
    expect(saved.body.data.identityModels.study).toEqual({ model: 'study-override' });
    expect(saved.body.data.modelSelections.study).toEqual({ source: 'kimi-code', profileId: subscriptionId });
    expect(saved.text).not.toContain('study-key-5678');
    expect(saved.text).not.toContain(fakeKey);

    const wrongSource = await saveSelection('study', { source: 'kimi-code', profileId: genericId });
    expect(wrongSource.status).toBe(400);

    const deleted = await request(app).delete(`/api/settings/profiles/${subscriptionId}`);
    expect(deleted.status).toBe(200);
    const afterDelete = await request(app).get('/api/settings');
    // A deleted profile is not silently replaced with the metered default.
    expect(afterDelete.body.data.modelSelections.study).toEqual({ source: 'kimi-code', profileId: subscriptionId });
    const refused = await saveSelection('study', { source: 'kimi-code', profileId: subscriptionId });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toContain('不可用');
  });

  it('merges concurrent work and study saves without dropping the other identity or old overrides', async () => {
    const { subscriptionId } = await createProfiles();
    await prisma.appSetting.update({ where: { id: 'default' }, data: { assistantIdentityJson: JSON.stringify({ study: { model: 'study-override', apiKey: 'study-key-5678' } }) } });
    const [work, study] = await Promise.all([
      saveSelection('work', { source: 'api' }),
      saveSelection('study', { source: 'kimi-code', profileId: subscriptionId }),
    ]);
    expect(work.status).toBe(200);
    expect(study.status).toBe(200);
    const final = await request(app).get('/api/settings');
    expect(final.body.data.modelSelections).toEqual({
      work: { source: 'api' },
      study: { source: 'kimi-code', profileId: subscriptionId },
    });
    const stored = await prisma.appSetting.findUniqueOrThrow({ where: { id: 'default' } });
    expect(JSON.parse(stored.assistantIdentityJson)).toMatchObject({
      work: { modelSelection: { source: 'api' } },
      study: { model: 'study-override', apiKey: 'study-key-5678', modelSelection: { source: 'kimi-code', profileId: subscriptionId } },
    });
  });

  it('falls back to the identity default only for malformed legacy records', async () => {
    await createProfiles();
    await prisma.appSetting.update({ where: { id: 'default' }, data: { assistantIdentityJson: JSON.stringify({ work: { modelSelection: { source: 'kimi-code' } }, study: { modelSelection: 'unknown' } }) } });
    const loaded = await request(app).get('/api/settings');
    expect(loaded.status).toBe(200);
    expect(loaded.body.data.modelSelections).toEqual({ work: null, study: null });

    const badSource = await saveSelection('work', { source: 'something-else' });
    expect(badSource.status).toBe(400);
    const unknownIdentity = await request(app).put('/api/settings/model-selection/personal').send({ source: 'api' });
    expect(unknownIdentity.status).toBe(400);
  });
});
