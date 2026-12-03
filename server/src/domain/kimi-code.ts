// Kimi Code membership guide, OpenAI Chat Completions base URLs.
export const kimiCodeRegions = {
  china: 'https://api.kimi.com/coding/v1',
  overseas: 'https://api.kimi.ai/coding/v1',
} as const;
export type ModelSource = 'api' | 'kimi-code';
export const kimiCodeModelIds = ['k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed'] as const;
export const kimiCodeModelsUrl = 'https://www.kimi.com/code/docs/kimi-code/models.html';
export const isKimiCodeBase = (url: string) => Object.values(kimiCodeRegions).some(base => base === url);

export type KimiLimit = 'quota' | 'concurrency' | 'temporary' | 'credit';

// The official error reference distinguishes several 429s by the first sentence
// (https://www.kimi.com/code/docs/en/kimi-code/error-reference.html). Only return a category.
export function classifyKimiLimit(message: unknown, code?: string, type?: string): KimiLimit | undefined {
  const text = typeof message === 'string' ? message.trim().replace(/^error, status code: 429, message:\s*/i, '') : '';
  const firstClause = text.split(/[.,]/, 1)[0];
  switch (firstClause) {
    case "You've reached your 5-hour usage limit":
    case "You've reached your weekly (7-day) usage limit":
    case "You've reached your monthly usage limit for this billing cycle": return 'quota';
    case 'Your credit balance is insufficient':
    case "Your organization's Extra Usage balance has run out":
    case "You've reached the Extra Usage limit set for your account by your organization": return 'credit';
    case "You've reached your concurrent request limit": return 'concurrency';
    case "We're receiving too many requests":
    case "We're receiving too many requests at the moment":
    case 'The engine is currently overloaded': return 'temporary';
  }
  if (code === 'insufficient_quota' || type === 'insufficient_quota') return 'quota';
  if (code === 'overloaded_error' || type === 'overloaded_error') return 'temporary';
}

const invalid = (message: string) => Object.assign(new Error(message), { code: 'MODEL_SOURCE_MISMATCH', status: 400 });

export function assertGenericModelTarget(baseUrl: string, apiKey: string) {
  const host = URL.canParse(baseUrl) ? new URL(baseUrl).hostname.toLowerCase().replace(/\.+$/, '') : '';
  if (['api.kimi.com', 'api.kimi.ai'].includes(host) || /(?:^|\s)sk-kimi-/i.test(apiKey.trim())) {
    throw invalid('Kimi Code 套餐地址和密钥只能用于手动选择的套餐配置');
  }
  if (/^(?:cookie\s*:|(?:session(?:id|_token)?|kimi[-_]auth)\s*=)/i.test(apiKey.trim())) {
    throw invalid('请填写 API Key，不能使用会话 Cookie');
  }
}

export function assertKimiCodeProfile(profile: { baseUrl: string; apiKey: string; model: string; name?: string }) {
  if (!isKimiCodeBase(profile.baseUrl)) throw invalid('请选择 Kimi Code 官方中国或海外套餐地址');
  if (!/^sk-kimi-[A-Za-z0-9_-]+$/.test(profile.apiKey)) throw invalid('请填写 Kimi Code Console 签发的套餐 API Key');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(profile.model) || /sk-kimi-/i.test(profile.model + ' ' + (profile.name ?? ''))) {
    throw invalid('请填写套餐支持的模型 ID，密钥只能填在 API Key 栏');
  }
}
