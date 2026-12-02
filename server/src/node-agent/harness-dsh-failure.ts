import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { asObject } from './harness-codex.js';

const reasons = new Map([
  ['AUTH', '模型鉴权失败'], ['ACCOUNT_SIGN_IN_REQUIRED', '模型账号需要登录'],
  ['ACCOUNT_TOKEN_INVALID', '模型账号令牌无效'], ['INVALID_CREDENTIAL', '模型凭据无效'],
  ['MISSING_CREDENTIAL', '缺少模型凭据'], ['CONTENT_REFUSED', '模型拒绝生成内容'],
  ['BLOCKED', 'DSH 阻止了本轮执行'], ['RATE_LIMIT', '模型请求达到频率限制'],
  ['QUOTA', '模型额度不足'], ['ACCOUNT_QUOTA', '模型账号额度不足'],
  ['CONTEXT_WINDOW_EXCEEDED', '超出模型上下文上限'], ['INVALID_REQUEST', '模型拒绝了请求参数'],
  ['UNKNOWN_MODEL', '模型不存在'], ['MODEL_UNSUPPORTED', '模型不受支持'],
  ['NO_ADAPTER', '没有可用的模型适配器'], ['SERVER', '模型服务出错'],
  ['TIMEOUT', '模型调用超时'], ['TRANSPORT', '模型连接中断'],
  ['STREAM_CLOSED', '模型响应流已关闭'], ['EMPTY_RESPONSE', '模型返回了空响应'],
  ['MALFORMED_RESPONSE', '模型响应格式异常'],
]);

type DshFailure = { code?: string; status?: number; modelNotFound?: true; noChannel?: 'default' | true };

/** Project only fixed classifications and an HTTP status. Provider text may contain an entire request. */
export function dshFailure(value: unknown, depth = 0): DshFailure {
  if (depth >= 7) return {};
  if (typeof value === 'string') {
    const detail = value.slice(0, 16_000).trim().replace(/^(?:Internal error:\s*)?(?:turn failed:\s*)?/i, '');
    const status = /^([45]\d{2})(?=\s|:|$)/.exec(detail)?.[1];
    const body = detail.replace(/^[45]\d{2}\s*:?\s*/, '');
    const http = status ? { status: Number(status) } : {};
    if (body.startsWith('{')) {
      try { return { ...dshFailure(JSON.parse(body), depth + 1), ...http }; } catch { /* Provider bodies are not always JSON. */ }
    }
    const noChannel = /\bno available channel under group default(?=$|[\s,)'"])/i.test(detail) ? 'default'
      : /\bno available channel\b/i.test(detail) ? true : undefined;
    return { ...http,
      ...(/\bmodel_not_found\b/i.test(detail) ? { modelNotFound: true } : {}),
      ...(noChannel ? { noChannel } : {}) };
  }
  const item = asObject(value);
  let facts: DshFailure = {};
  for (const key of ['message', 'details', 'data', 'failure', 'error', '_meta']) {
    if (item[key] !== undefined) facts = { ...facts, ...dshFailure(item[key], depth + 1) };
  }
  const code = typeof item.code === 'string' ? item.code : '';
  const status = item.status ?? item.statusCode ?? /^HTTP_([45]\d{2})$/.exec(code)?.[1];
  const http = typeof status === 'number' || typeof status === 'string' && /^[45]\d{2}$/.test(status) ? Number(status) : 0;
  return { ...facts, ...(reasons.has(code) ? { code } : {}),
    ...(Number.isInteger(http) && http >= 400 && http <= 599 ? { status: http } : {}),
    ...(code === 'model_not_found' || item.modelNotFound === true ? { modelNotFound: true } : {}),
    ...(item.noChannel === 'default' || item.noChannel === true ? { noChannel: item.noChannel } : {}) };
}

export function dshTurnError(value: unknown) {
  const { code, status, modelNotFound, noChannel } = dshFailure(value);
  const message = [status && `HTTP ${status}`, modelNotFound && 'model_not_found',
    noChannel === 'default' ? 'no available channel under group default' : noChannel && 'no available channel',
    code && `${reasons.get(code)} (${code})`].filter(Boolean).join(' · ');
  return message ? `DSH 当前轮执行失败 · ${message}` : 'DSH 当前轮执行失败';
}

function failurePath(dataDir: string, home: string, cwd: string, sessionId: string, turnId: string) {
  const key = createHash('sha256').update(JSON.stringify([home, cwd, sessionId, turnId])).digest('hex');
  return resolve(dataDir, 'harness', 'dsh-failures', key + '.json');
}

export async function saveDshFailure(dataDir: string, home: string, cwd: string, sessionId: string, turnId: string, failure: DshFailure) {
  const file = failurePath(dataDir, home, cwd, sessionId, turnId);
  const temp = file + '.' + randomUUID();
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(dshFailure(failure)), { mode: 0o600 });
    await rename(temp, file);
  } catch {
    await rm(temp, { force: true }).catch(() => undefined);
  }
}

export async function readDshFailure(dataDir: string, home: string, cwd: string, sessionId: string, turnId: string) {
  try { return dshFailure(JSON.parse(await readFile(failurePath(dataDir, home, cwd, sessionId, turnId), 'utf8'))); }
  catch { return null; }
}
