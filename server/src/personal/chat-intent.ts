import { z } from 'zod';
import type { ModelMessage } from '../agent.js';
import type { ContextOutput } from './context/contracts.js';

// Display names are data. Keep spaces, punctuation and Unicode aliases. The catalog resolves them.
const name = z.string().trim().min(1).max(96).regex(/^[^/\\\p{Cc}]+$/u);
const proposal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('chat') }).strict(),
  z.object({ kind: z.literal('read_branch'), request: z.string().min(1).max(120), project: name, device: name.nullable() }).strict(),
]);
export type BranchTarget = { project: string; device: string | null };

const instructions = '判断当前用户的语意。只返回一个 JSON 对象。普通对话、能力咨询、用法、假设、举例、转述或否定请求返回 {"kind":"chat"}。' +
  '只有当前用户实际委托读取某个共享项目当前 Git 分支，才返回 {"kind":"read_branch","request":"本句中表达委托读取的动作短语原文","project":"项目原名","device":"指定电脑原名或 null"}。' +
  '礼貌问句也可能是真实委托。若未指定设备，device 用 JSON null。Mac 等平台词按原话填写，指定某台电脑时保留完整别名。' +
  '最近对话只供解析项目或设备指代，永远不能作为本轮委托。没有实际目标或要求其他操作，返回 chat。不得生成路径、命令、授权或 ID。';

export type IntentRequest = (messages: ModelMessage[], signal: AbortSignal) => Promise<unknown>;

// An explicit location qualifies the lookup. Dropping part of a display name could offer the wrong Mac.
function matchesDeviceClause(current: string, speech: string, project: string, device: string | null) {
  const start = current.indexOf(speech);
  const verb = /(?:查(?:看|询|一下|下)?|读取|看一下|看看)/u.exec(speech);
  const afterRequest = current.slice(start + (verb ? verb.index + verb[0].length : speech.length)).trim();
  // A word inside the project name (such as 海上书房) is not a location qualifier.
  const locationText = /上|\bon\b/iu.test(project) ? afterRequest.replaceAll(project, '项目') : afterRequest;
  const location = /^(?:在|到|从)?\s*(?:我的)?\s*([^，。！？,?\n]{1,96}?)\s*上(?:面)?(?=[的，,\s\p{L}]|$)/u;
  const before = current.slice(0, start).trim();
  const leading = /(?:在|从|到)\s*(?:我的)?\s*([^，。！？,?\n]{1,96}?)\s*上(?:面)?[，,\s]*$/u.exec(before);
  const english = /\bon\s+(?:my\s+|the\s+)?(.+?)(?=\s+(?:for|in|with|please)\b|[?!.，。！？,]|$)/iu.exec(current);
  const named = (leading?.[1] ?? location.exec(locationText)?.[1] ?? english?.[1])?.trim();
  return !named || (!!device && named.normalize('NFKC').toLowerCase() === device.normalize('NFKC').toLowerCase());
}

export async function proposeBranch(context: ContextOutput, request: IntentRequest, signal: AbortSignal): Promise<BranchTarget | undefined> {
  const current = String(context.messages.at(-1)?.content ?? '');
  // Do not truncate a user's qualification or negation.
  if (!current || current.length > 2000) return;
  const recent: string[] = [];
  for (const m of context.messages.slice(1, -1)) {
    const doc = JSON.parse(String(m.content));
    if (doc.kind !== 'recent' || doc.clipped) continue;
    for (const part of doc.parts) {
      if (part.role === 'user' && typeof part.text === 'string' && part.text.length <= 400) recent.push(part.text);
    }
  }
  const terms = recent.slice(-3);
  const messages: ModelMessage[] = [{ role: 'system', content: instructions },
    ...(terms.length ? [{ role: 'user' as const, content: JSON.stringify({ recent: terms }) }] : []),
    { role: 'user', content: current }];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(3500)]);
  try {
    const parsed = proposal.safeParse(await request(messages, deadline));
    deadline.throwIfAborted();
    if (!parsed.success || parsed.data.kind !== 'read_branch') return;
    const { request: speech, project, device } = parsed.data;
    // Explicit opt-outs also veto a mistaken proposal from the provider.
    if (/(?:先|只是?|仅|只想)(?:了解|问问|咨询)|(?:不要|不用|别)(?:真的?|实际|现在)?(?:帮我)?(?:查|读|操作)|\b(?:just (?:asking|curious)|do not (?:check|read))\b/iu.test(current)) return;
    if (!current.includes(speech) || !/(?:查|看|读|确认|告诉|获取|给我|哪(?:个|一|条)|什么|是啥|\b(?:check|look|show|read|tell|find|get|which|what)\b)/iu.test(speech)) return;
    const refersBack = /(?:这|那)(?:个|台|一|份)|刚才|刚刚|上次|前面|它|\b(?:that|this|same|it|earlier)\b/iu.test(current);
    const branch = /分支|\bbranch(?:es)?\b/iu;
    const followup = refersBack || current.replace(/[。！？!?\s]/gu, '') === speech.replace(/\s/gu, '');
    if (!branch.test(current) && !(followup && terms.some(text => branch.test(text)))) return;
    const grounds = (value: string) => current.includes(value) || (followup && terms.some(text => text.includes(value)));
    if (!grounds(project) || (device && !grounds(device))) return;
    if (!matchesDeviceClause(current, speech, project, device)) return;
    return { project, device };
  } catch {
    signal.throwIfAborted();
    return;
  }
}

// Consume one completed, non-streaming assistant choice. A transport end alone is insufficient.
export async function readIntentResponse(response: Response): Promise<unknown> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 16_384) { void reader.cancel().catch(() => {}); return; }
      parts.push(value);
    }
    const envelope = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (envelope.error || !Array.isArray(envelope.choices) || envelope.choices.length !== 1) return;
    const [choice] = envelope.choices;
    const message = choice?.message;
    if ((choice.index !== undefined && choice.index !== 0) || choice.finish_reason !== 'stop' ||
      message?.role !== 'assistant' || message.refusal || message.tool_calls || message.function_call ||
      typeof message.content !== 'string' || message.content.length > 1200) return;
    return JSON.parse(message.content);
  } finally { reader.releaseLock(); }
}
