import { assertGenericModelTarget, assertKimiCodeProfile, type ModelSource } from '../domain/kimi-code.js';
import { randomUUID } from 'node:crypto';
import { defaultMobileNavigationJson } from '../domain/mobile-navigation.js';
import { prisma } from '../infrastructure/prisma.js';
import { localize } from '../i18n/index.js';
import { fetchModelCatalog, probeModelWindow, type ModelCatalog, type ModelWindowProbe } from './model-window.js';

export type ModelConfig = { source?: ModelSource; baseUrl: string; apiKey: string; model: string; contextWindow?: number | null };
/** One saved provider config in `model_profiles_json`; the API key stays server-side like the legacy row. */
export type StoredModelProfile = { source?: ModelSource; id: string; name: string; baseUrl: string; apiKey: string; model: string; contextWindow: number | null };
export type PublicModelProfile = { source?: ModelSource; id: string; name: string; baseUrl: string; model: string; contextWindow: number | null; apiKeyConfigured: boolean; apiKeyMasked: string | null };
/** The model or subscription an assistant identity explicitly saved for its next message. */
export type PublicModelSelection = { source: 'api' } | { source: 'kimi-code'; profileId: string };
export type PublicSettings = { baseUrl: string; model: string; contextWindow: number | null; apiKeyConfigured: boolean; apiKeyMasked: string | null; profiles: PublicModelProfile[]; activeProfileId: string; identityModels: Record<'work' | 'study', { model: string } | null>; modelSelections: Record<'work' | 'study', PublicModelSelection | null> };
/** 0 / empty means unknown. Kept within a plausible model-window range. */
export const CONTEXT_WINDOW_MIN = 1024;
export const CONTEXT_WINDOW_MAX = 10_000_000;
const windowOrNull = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= CONTEXT_WINDOW_MIN && value <= CONTEXT_WINDOW_MAX ? value : null;
export type AssistantIdentityModelOverride = { baseUrl?: string; apiKey?: string; model?: string; contextWindow?: number };
type AssistantIdentitySettings = AssistantIdentityModelOverride & { modelSelection?: unknown };
function readAssistantIdentityJson(raw: string | null | undefined): Record<string, AssistantIdentitySettings> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, AssistantIdentitySettings>;
  } catch { return {}; }
}
/** Only an explicit, known selection survives; malformed legacy data falls back to the identity default. */
function readModelSelection(value: unknown): PublicModelSelection | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const item = value as Record<string, unknown>;
  if (item.source === 'api') return { source: 'api' };
  if (item.source === 'kimi-code' && typeof item.profileId === 'string' && item.profileId.trim()) return { source: 'kimi-code', profileId: item.profileId.trim() };
  return null;
}
export interface CredentialStore { read(): Promise<string | null>; write(value: string): Promise<void>; clear(): Promise<void>; }
const now = () => new Date().toISOString();
const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

function readModelProfiles(raw: string | null | undefined): StoredModelProfile[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is StoredModelProfile => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
      const p = item as Partial<StoredModelProfile>;
      return typeof p.id === 'string' && !!p.id && typeof p.name === 'string' && typeof p.baseUrl === 'string' && typeof p.apiKey === 'string' && typeof p.model === 'string';
    }).map((p) => ({ ...p, contextWindow: windowOrNull(p.contextWindow) }));
  } catch { return []; }
}

export class SqliteCredentialStore implements CredentialStore {
  async read() { return (await prisma.appSetting.findUnique({ where: { id: 'default' } }))?.openaiApiKey || null; }
  async write(value: string) { await prisma.appSetting.upsert({ where: { id: 'default' }, create: { mobileNavigationJson: defaultMobileNavigationJson, id: 'default', openaiApiKey: value, createdAt: now(), updatedAt: now() }, update: { openaiApiKey: value, updatedAt: now() } }); }
  async clear() { await prisma.appSetting.updateMany({ where: { id: 'default' }, data: { openaiApiKey: '', updatedAt: now() } }); }
}

export class SettingsService {
  private readonly id = 'default';
  private readonly SEED_PROFILE_ID = 'default';
  constructor(private readonly credentialsStore: CredentialStore = new SqliteCredentialStore()) {}
  private normalizeBaseUrl(value: string) { const baseUrl = value.trim().replace(/\/+$/, ''); try { const parsed = new URL(baseUrl); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); } catch { throw badRequest('接口地址必须是有效的 HTTP(S) URL'); } return baseUrl; }
  private validateModel(value: string) { const model = value.trim(); if (!model || model.length > 200) throw badRequest('模型名称不能为空且不能超过 200 个字符'); return model; }
  private validateKey(value: string) { const apiKey = value.trim(); if (!apiKey || apiKey.length > 1000) throw badRequest('API Key 不能为空且不能超过 1000 个字符'); return apiKey; }
  private mask(apiKey: string) { return apiKey ? `${apiKey.slice(0, Math.min(3, apiKey.length))}...${apiKey.slice(-4)}` : null; }
  async getStored() { return prisma.appSetting.findUnique({ where: { id: this.id } }); }
  async getPublic() {
    const { profiles, activeProfileId } = await this.ensureProfiles();
    const setting = await this.getStored();
    const apiKey = await this.credentialsStore.read();
    const identitySettings = readAssistantIdentityJson(setting?.assistantIdentityJson);
    const identityModels: PublicSettings['identityModels'] = { work: null, study: null };
    const modelSelections: PublicSettings['modelSelections'] = { work: null, study: null };
    for (const identityId of ['work', 'study'] as const) {
      modelSelections[identityId] = readModelSelection(identitySettings[identityId]?.modelSelection);
      try {
        const config = await this.credentials(identityId);
        identityModels[identityId] = config ? { model: config.model } : null;
      } catch { identityModels[identityId] = null; }
    }
    return { baseUrl: setting?.openaiBaseUrl ?? '', model: setting?.openaiModel ?? '', contextWindow: windowOrNull(setting?.openaiContextWindow), apiKeyConfigured: Boolean(apiKey), apiKeyMasked: this.mask(apiKey ?? ''), activeProfileId, profiles: profiles.map((profile) => this.toPublicProfile(profile)), identityModels, modelSelections } satisfies PublicSettings;
  }
  /** 模型配置：全局一套；非 work 身份可用 app_settings.assistantIdentityJson 覆盖 baseUrl/apiKey/model，空字段回落全局。 */
  async credentials(identityId?: string): Promise<ModelConfig | null> {
    const setting = await this.getStored();
    const apiKey = await this.credentialsStore.read();
    if (!setting?.openaiBaseUrl || !apiKey || !setting.openaiModel) return null;
    const base = { baseUrl: setting.openaiBaseUrl, apiKey, model: setting.openaiModel, contextWindow: windowOrNull(setting.openaiContextWindow) };
    assertGenericModelTarget(base.baseUrl, base.apiKey);
    if (!identityId || identityId === 'work') return base;
    const overrides = readAssistantIdentityJson(setting.assistantIdentityJson)[identityId];
    if (!overrides) return base;
    const model = overrides.model?.trim() || base.model;
    // A different model must not inherit the global model's window.
    const contextWindow = windowOrNull(overrides.contextWindow) ?? (model === base.model ? base.contextWindow : null);
    const config = { baseUrl: overrides.baseUrl?.trim() || base.baseUrl, apiKey: overrides.apiKey?.trim() || base.apiKey, model, contextWindow };
    assertGenericModelTarget(config.baseUrl, config.apiKey);
    return config.baseUrl && config.apiKey && config.model ? config : base;
  }
  async subscriptionProfile(id: string) {
    const { profiles } = await this.ensureProfiles();
    const profile = profiles.find(item => item.id === id && item.source === 'kimi-code');
    if (!profile) throw badRequest('所选 Kimi Code 套餐配置不可用，请重新选择');
    assertKimiCodeProfile(profile);
    return profile;
  }
  /** Save only the explicit next-turn choice for one assistant identity; other identity settings stay untouched. */
  async saveModelSelection(identityId: 'work' | 'study', input: { source: 'api' } | { source: 'kimi-code'; profileId: string }) {
    const { profiles } = await this.ensureProfiles();
    let selection: PublicModelSelection;
    if (input.source === 'kimi-code') {
      const profile = profiles.find(item => item.id === input.profileId && item.source === 'kimi-code');
      if (!profile) throw badRequest('所选 Kimi Code 套餐配置不可用，请重新选择');
      assertKimiCodeProfile(profile);
      selection = { source: 'kimi-code', profileId: profile.id };
    } else {
      selection = { source: 'api' };
    }
    // assistantIdentityJson is shared by both identities and by legacy model overrides. Read-modify-write
    // must not let two simultaneous saves replace each other, so compare-and-swap the exact stored JSON.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      let setting = await this.getStored();
      if (!setting) {
        try {
          setting = await prisma.appSetting.create({
            data: { mobileNavigationJson: defaultMobileNavigationJson, id: this.id, createdAt: now(), updatedAt: now() },
          });
        } catch { continue; }
      }
      const currentJson = setting.assistantIdentityJson;
      const identities = readAssistantIdentityJson(currentJson);
      const next = {
        ...identities,
        [identityId]: { ...(identities[identityId] ?? {}), modelSelection: selection },
      };
      const updated = await prisma.appSetting.updateMany({
        where: { id: this.id, assistantIdentityJson: currentJson },
        data: { assistantIdentityJson: JSON.stringify(next), updatedAt: now() },
      });
      if (updated.count === 1) return this.getPublic();
    }
    throw Object.assign(new Error('模型选择保存冲突，请重试'), { status: 409, code: 'MODEL_SELECTION_CONFLICT' });
  }
  /** Window for the model a given identity actually calls; null when unknown. */
  async contextWindow(identityId?: string) { return (await this.credentials(identityId))?.contextWindow ?? null; }
  /** Read-only probe. Only a legacy empty query or an unchanged saved profile may reuse its Key. */
  async probeContextWindow(input: { baseUrl?: string; model?: string; apiKey?: string; profileId?: string } = {}): Promise<ModelWindowProbe> {
    const setting = await this.getStored();
    const legacyActive = !input.baseUrl?.trim() && !input.model?.trim() && !input.apiKey?.trim() && !input.profileId;
    const profile = input.profileId ? readModelProfiles(setting?.modelProfilesJson).find(item => item.id === input.profileId) : undefined;
    if (input.profileId && !profile) throw badRequest('配置不存在或已被删除');
    if (profile?.source === 'kimi-code') throw badRequest('套餐模型 ID 请按会员权益手动填写');
    const baseUrl = legacyActive ? setting?.openaiBaseUrl ?? '' : input.baseUrl?.trim() ? this.normalizeBaseUrl(input.baseUrl) : profile ? this.normalizeBaseUrl(profile.baseUrl) : '';
    const model = legacyActive ? setting?.openaiModel ?? '' : input.model?.trim() || profile?.model || '';
    const sameSavedTarget = Boolean(profile && baseUrl === this.normalizeBaseUrl(profile.baseUrl));
    const apiKey = input.apiKey?.trim() || (legacyActive ? await this.credentialsStore.read() : sameSavedTarget ? profile?.apiKey : '') || '';
    if (!baseUrl || !model) throw badRequest('请先填写接口地址和模型名称');
    if (!apiKey) throw badRequest('请先填写 API Key');
    assertGenericModelTarget(baseUrl, apiKey);
    return probeModelWindow({ baseUrl, apiKey, model });
  }
  private validateWindow(value: number | null | undefined) { if (value === undefined) return undefined; if (value === null || value === 0) return 0; if (!windowOrNull(value)) throw badRequest(`上下文上限须为 ${CONTEXT_WINDOW_MIN} 到 ${CONTEXT_WINDOW_MAX} 之间的整数，留空表示未知`); return value; }
  private validateProfileName(value: string) { const name = value.trim(); if (!name || name.length > 60) throw badRequest('配置名称不能为空且不能超过 60 个字符'); return name; }
  private newProfileId() { return `p_${randomUUID()}`; }
  private toPublicProfile(profile: StoredModelProfile): PublicModelProfile { return { ...(profile.source ? { source: profile.source } : {}), id: profile.id, name: profile.name, baseUrl: profile.baseUrl, model: profile.model, contextWindow: profile.contextWindow, apiKeyConfigured: Boolean(profile.apiKey), apiKeyMasked: this.mask(profile.apiKey) }; }
  private resolveActiveId(profiles: StoredModelProfile[], activeId: string) {
    const defaults = profiles.filter(profile => !profile.source || profile.source === 'api');
    return defaults.find(profile => profile.id === activeId)?.id ?? defaults[0]?.id ?? '';
  }
  private async persistProfiles(profiles: StoredModelProfile[], activeProfileId: string) {
    const data = {
      modelProfilesJson: JSON.stringify(profiles), activeModelProfileId: activeProfileId, updatedAt: now(),
      ...(!activeProfileId ? { openaiBaseUrl: '', openaiModel: '', openaiApiKey: '', openaiContextWindow: 0 } : {}),
    };
    await prisma.appSetting.upsert({ where: { id: this.id }, create: { mobileNavigationJson: defaultMobileNavigationJson, id: this.id, createdAt: now(), ...data }, update: data });
  }
  /** 把使用中的档案写回旧 openai_* 列，credentials()/contextWindow() 等既有读方零改动。 */
  private async materializeProfile(profile: StoredModelProfile) {
    if (profile.source && profile.source !== 'api') throw badRequest('套餐配置只能在发送消息时选择');
    assertGenericModelTarget(profile.baseUrl, profile.apiKey);
    await prisma.appSetting.upsert({
      where: { id: this.id },
      create: { mobileNavigationJson: defaultMobileNavigationJson, id: this.id, openaiBaseUrl: profile.baseUrl, openaiApiKey: profile.apiKey, openaiModel: profile.model, openaiContextWindow: profile.contextWindow ?? 0, createdAt: now(), updatedAt: now() },
      update: { openaiBaseUrl: profile.baseUrl, openaiApiKey: profile.apiKey, openaiModel: profile.model, openaiContextWindow: profile.contextWindow ?? 0, updatedAt: now() },
    });
    await this.credentialsStore.write(profile.apiKey);
  }
  /** 旧库只有一行 openai_* 配置：首次读到空 profiles 时收进一条「默认配置」档案。幂等，只发生一次。 */
  private async ensureProfiles(): Promise<{ profiles: StoredModelProfile[]; activeProfileId: string }> {
    const setting = await this.getStored();
    const profiles = readModelProfiles(setting?.modelProfilesJson);
    if (profiles.length || !(setting?.openaiBaseUrl || setting?.openaiModel || setting?.openaiApiKey)) return { profiles, activeProfileId: this.resolveActiveId(profiles, setting?.activeModelProfileId ?? '') };
    const seeded: StoredModelProfile = { id: this.SEED_PROFILE_ID, name: '默认配置', baseUrl: setting?.openaiBaseUrl ?? '', apiKey: (await this.credentialsStore.read()) ?? setting?.openaiApiKey ?? '', model: setting?.openaiModel ?? '', contextWindow: windowOrNull(setting?.openaiContextWindow) };
    await this.persistProfiles([seeded], seeded.id);
    return { profiles: [seeded], activeProfileId: seeded.id };
  }
  private async testOrThrow(testConnection: (config: ModelConfig) => Promise<void>, config: ModelConfig) {
    try { await testConnection(config); } catch (error) {
      if (error && typeof error === 'object' && 'status' in error) throw error;
      throw Object.assign(error instanceof Error ? error : new Error('模型连接测试失败'), { status: 502, code: 'SETTINGS_CONNECTION_FAILED' });
    }
  }
  /** 通用配置先测试；套餐只校验格式，不占用额度，也不写入默认凭据。 */
  async saveProfile(input: { source?: ModelSource; profileId?: string; name?: string; baseUrl: string; model: string; apiKey?: string; contextWindow?: number | null }, testConnection: (config: ModelConfig) => Promise<void>) {
    const { profiles, activeProfileId } = await this.ensureProfiles();
    const existing = input.profileId ? profiles.find((profile) => profile.id === input.profileId) : undefined;
    if (input.profileId && !existing) throw badRequest('配置不存在或已被删除');
    const name = input.name !== undefined ? this.validateProfileName(input.name) : existing?.name ?? '默认配置';
    // 部分更新（如卡片上只换模型）：缺省字段沿用已存值；新建必须给全。
    const source = input.source ?? existing?.source ?? 'api';
    if (source !== 'api' && source !== 'kimi-code') throw badRequest('不支持此模型配置来源');
    if (existing && source !== (existing.source ?? 'api')) throw badRequest('修改来源请新建配置');
    const draftUrl = input.baseUrl ?? existing?.baseUrl ?? '';
    const baseUrl = source === 'kimi-code' ? draftUrl : this.normalizeBaseUrl(draftUrl);
    const model = input.model !== undefined || !existing ? this.validateModel(input.model ?? '') : existing.model;
    const apiKey = input.apiKey?.trim() || existing?.apiKey || '';
    if (!apiKey) throw badRequest('首次配置必须提供 API Key');
    this.validateKey(apiKey);
    const keepWindow = existing && (source !== 'kimi-code' || model === existing.model);
    const contextWindow = input.contextWindow === undefined
      ? keepWindow ? existing.contextWindow : null
      : windowOrNull(this.validateWindow(input.contextWindow)) ?? null;
    const next: StoredModelProfile = { ...(source === 'kimi-code' ? { source } : {}), id: existing?.id ?? this.newProfileId(), name, baseUrl, apiKey, model, contextWindow };
    if (source === 'kimi-code') {
      if (existing && baseUrl !== existing.baseUrl && !input.apiKey?.trim()) throw badRequest('更换地区时请重新填写该地区的套餐密钥');
      assertKimiCodeProfile(next);
    } else {
      assertGenericModelTarget(baseUrl, apiKey);
      await this.testOrThrow(testConnection, { baseUrl, apiKey, model });
    }
    const nextProfiles = existing ? profiles.map((profile) => (profile.id === next.id ? next : profile)) : [...profiles, next];
    const nextActive = this.resolveActiveId(nextProfiles, activeProfileId);
    await this.persistProfiles(nextProfiles, nextActive);
    if (next.id === nextActive) await this.materializeProfile(next);
    return this.getPublic();
  }
  async deleteProfile(profileId: string) {
    const { profiles, activeProfileId } = await this.ensureProfiles();
    if (!profiles.some((profile) => profile.id === profileId)) throw badRequest('配置不存在或已被删除');
    if (profiles.length === 1 && profileId === activeProfileId) throw badRequest('至少保留一套配置');
    const nextProfiles = profiles.filter((profile) => profile.id !== profileId);
    const nextActive = this.resolveActiveId(nextProfiles, activeProfileId);
    const replacement = activeProfileId === profileId ? nextProfiles.find(p => p.id === nextActive) : undefined;
    if (replacement) assertGenericModelTarget(replacement.baseUrl, replacement.apiKey);
    await this.persistProfiles(nextProfiles, nextActive);
    if (replacement) await this.materializeProfile(replacement);
    else if (profileId === activeProfileId) await this.credentialsStore.clear();
    return this.getPublic();
  }
  async activateProfile(profileId: string) {
    const { profiles } = await this.ensureProfiles();
    const profile = profiles.find((item) => item.id === profileId);
    if (!profile) throw badRequest('配置不存在或已被删除');
    if (profile.source && profile.source !== 'api') throw badRequest('套餐配置只能在发送消息时选择');
    assertGenericModelTarget(profile.baseUrl, profile.apiKey);
    await this.persistProfiles(profiles, profile.id);
    await this.materializeProfile(profile);
    return this.getPublic();
  }
  /** 复制一套配置（连同已存的 Key）；内容没变，不做连接测试。 */
  async copyProfile(profileId: string) {
    const { profiles, activeProfileId } = await this.ensureProfiles();
    const source = profiles.find((profile) => profile.id === profileId);
    if (!source) throw badRequest('配置不存在或已被删除');
    const copy: StoredModelProfile = { ...source, id: this.newProfileId(), name: localize(`${source.name} 副本`) };
    const index = profiles.findIndex((profile) => profile.id === profileId);
    await this.persistProfiles([...profiles.slice(0, index + 1), copy, ...profiles.slice(index + 1)], activeProfileId);
    return this.getPublic();
  }
  /** Generic /models proxy. Drafts never borrow the active Key; only an unchanged saved profile can reuse its own. */
  async fetchModelCatalog(input: { baseUrl?: string; apiKey?: string; profileId?: string } = {}): Promise<ModelCatalog> {
    const { profiles, activeProfileId } = await this.ensureProfiles();
    const legacyActive = !input.baseUrl?.trim() && !input.apiKey?.trim() && !input.profileId;
    const profile = input.profileId ? profiles.find(profile => profile.id === input.profileId) : legacyActive ? profiles.find(profile => profile.id === activeProfileId) : undefined;
    if (input.profileId && !profile) throw badRequest('配置不存在或已被删除');
    if (profile?.source === 'kimi-code') throw badRequest('套餐模型 ID 请按会员权益手动填写');
    const baseUrl = input.baseUrl?.trim() ? this.normalizeBaseUrl(input.baseUrl) : profile ? this.normalizeBaseUrl(profile.baseUrl) : '';
    if (!baseUrl) throw badRequest('请先填写接口地址');
    const sameSavedTarget = Boolean(input.profileId && profile && baseUrl === this.normalizeBaseUrl(profile.baseUrl));
    const apiKey = input.apiKey?.trim() || (sameSavedTarget || legacyActive ? profile?.apiKey : '') || '';
    if (!apiKey) throw badRequest('请先填写 API Key');
    assertGenericModelTarget(baseUrl, apiKey);
    return fetchModelCatalog({ baseUrl, apiKey });
  }
  /** 旧客户端的整份保存：写进「使用中」的档案；全新库则建立默认档案。 */
  async save(input: { baseUrl: string; model: string; apiKey?: string; contextWindow?: number | null }, testConnection: (config: ModelConfig) => Promise<void>) {
    const { activeProfileId } = await this.ensureProfiles();
    return activeProfileId ? this.saveProfile({ profileId: activeProfileId, baseUrl: input.baseUrl, model: input.model, apiKey: input.apiKey, contextWindow: input.contextWindow }, testConnection) : this.saveProfile({ name: '默认配置', ...input }, testConnection);
  }
  async clearApiKey() {
    const { profiles, activeProfileId } = await this.ensureProfiles();
    const active = profiles.find((profile) => profile.id === activeProfileId);
    if (!active) { if (await this.getStored()) await this.credentialsStore.clear(); return this.getPublic(); }
    const cleared = { ...active, apiKey: '' };
    await this.persistProfiles(profiles.map((profile) => (profile.id === cleared.id ? cleared : profile)), activeProfileId);
    await this.materializeProfile(cleared);
    return this.getPublic();
  }
}
