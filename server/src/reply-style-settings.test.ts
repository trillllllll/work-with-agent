import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from './test-auth.js';
import { app } from './app.js';
import { prisma } from './infrastructure/prisma.js';
import { ContextService } from './application/conversation.js';
import { previewChatContext, startChat } from './agent/runs.js';
import { AgentService, type ModelMessage, type ModelAdapter } from './agent.js';
import * as assembly from './agent/assemble.js';
import { assembleRunMessages } from './agent/assemble.js';
import { DEFAULT_REPLY_STYLE, LEGACY_DEFAULT_REPLY_STYLE, replyStyleSettings, saveReplyStyle } from './application/reply-style-settings.js';
import { systemPromptFor, lazySystemPrompt } from './agent/tool-loading.js';
import { runWithLocale } from './i18n/index.js';

describe('assistant reply style', () => {
  beforeEach(async () => { await prisma.appSetting.deleteMany(); });
  afterEach(() => vi.restoreAllMocks());

  it('returns the default without creating model settings', async () => {
    const response = await request(app).get('/api/settings/reply-style');
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ replyStyle: DEFAULT_REPLY_STYLE, defaultReplyStyle: DEFAULT_REPLY_STYLE });
    expect(await prisma.appSetting.count()).toBe(0);
  });

  it('treats stored legacy default as following the current default', async () => {
    // 省略 replyStyle 的创建路径（如保存模型配置）按 schema 默认把旧文案写进数据库。
    await prisma.appSetting.create({ data: { id: 'default', openaiModel: 'existing' } });
    expect((await prisma.appSetting.findUnique({ where: { id: 'default' } }))?.replyStyle).toBe(LEGACY_DEFAULT_REPLY_STYLE);
    expect((await request(app).get('/api/settings/reply-style')).body.data).toEqual({ replyStyle: DEFAULT_REPLY_STYLE, defaultReplyStyle: DEFAULT_REPLY_STYLE });
    const run = await startChat({ message: '你好' });
    const messages = await assembleRunMessages({ runId: run.id, conversationId: run.conversationId, sourceUserMessageId: run.sourceUserMessageId, context: JSON.parse(run.contextJson), userText: '', contextService: new ContextService() });
    expect(String(messages[0].content)).toContain(`【回复风格】\n以下偏好只约束表达方式，不改变事实、权限、审批或系统规定的回复语言。\n${DEFAULT_REPLY_STYLE}`);
  });

  it('keeps the builtin answer-style section in full and lazy prompts for both identities', () => {
    for (const identityId of ['work', 'study'] as const) {
      expect(systemPromptFor(identityId)).toContain('【回答风格】');
      expect(lazySystemPrompt(identityId)).toContain('【回答风格】');
    }
  });

  it.each(['work', 'study'] as const)('creates only the %s preference on first save', async first => {
    const other = first === 'work' ? 'study' : 'work';
    expect((await replyStyleSettings(first)).replyStyle).toBe(DEFAULT_REPLY_STYLE);
    await saveReplyStyle(first, '');
    expect((await replyStyleSettings(other)).replyStyle).toBe(DEFAULT_REPLY_STYLE);
    await saveReplyStyle(other, 'other custom');
    expect((await replyStyleSettings(first)).replyStyle).toBe('');
    await saveReplyStyle(first, DEFAULT_REPLY_STYLE);
    expect((await replyStyleSettings(other)).replyStyle).toBe('other custom');
  });

  it('keeps scoped routes independent and maps a legacy save to Work only', async () => {
    const path = '/api/settings/reply-style';
    const save = (suffix: string, replyStyle: string) => request(app).patch(path + suffix).send({ replyStyle });
    const [work, study] = await Promise.all([save('/work', '一行'), save('/study', ' 两行\n学习 ')]);
    expect(work.body.data.replyStyle).toBe('一行');
    expect(study.body.data.replyStyle).toBe('两行\n学习');
    expect((await save('', '')).body.data.replyStyle).toBe('');
    expect((await request(app).get(path + '/work')).body.data.replyStyle).toBe('');
    expect((await request(app).get(path + '/study')).body.data.replyStyle).toBe('两行\n学习');
    expect((await save('/unknown', 'invalid')).status).toBe(404);
    expect((await save('/study', 'x'.repeat(1001))).status).toBe(400);
    expect((await save('/study', DEFAULT_REPLY_STYLE)).body.data.replyStyle).toBe(DEFAULT_REPLY_STYLE);
    expect((await request(app).get(path)).body.data.replyStyle).toBe('');
  });

  it('rejects a guessed personal style without changing Work or Study', async () => {
    await saveReplyStyle('work', 'work fixture');
    await saveReplyStyle('study', 'study fixture');
    const path = '/api/settings/reply-style/personal';
    expect((await request(app).get(path)).status).toBe(404);
    expect((await request(app).patch(path).send({ replyStyle: 'unexpected' })).status).toBe(404);
    await expect(replyStyleSettings('personal')).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
    await expect(saveReplyStyle('personal', 'unexpected')).rejects.toMatchObject({ code: 'INVALID_IDENTITY' });
    expect((await replyStyleSettings('work')).replyStyle).toBe('work fixture');
    expect((await replyStyleSettings('study')).replyStyle).toBe('study fixture');
  });

  it('previews and continues each existing thread with only its current style', async () => {
    const prompts: string[] = [];
    const agent = new AgentService({ stream: async function* (messages: ModelMessage[]) {
      prompts.push(String(messages[0].content));
      yield { text: '合成回复' };
    } } as ModelAdapter);
    const preview = vi.spyOn(assembly, 'assemblePreviewMessages');
    const work = await agent.chat({ identityId: 'work', message: '你好' });
    const study = await agent.chat({ identityId: 'study', message: '你好' });
    expect(prompts).toHaveLength(2);
    expect(prompts.every(prompt => prompt.includes(DEFAULT_REPLY_STYLE))).toBe(true);
    const threads = [work.conversationId!, study.conversationId!];
    const history = await prisma.message.findMany({ where: { conversationId: { in: threads } }, orderBy: { id: 'asc' } });
    const runs = await prisma.agentRun.findMany({ where: { conversationId: { in: threads } }, select: { id: true, modelMessagesJson: true }, orderBy: { id: 'asc' } });
    await saveReplyStyle('work', 'Work-only style');
    await saveReplyStyle('study', 'Study-only style');
    for (const [conversationId, identity, other] of [[threads[0], 'Work', 'Study'], [threads[1], 'Study', 'Work']]) {
      // Even a stale identity in the composer cannot change the owner of this thread.
      for (const draft of [{ identityId: identity.toLowerCase() }, { conversationId, identityId: other.toLowerCase() }]) {
        await previewChatContext({ ...draft, message: '继续' });
        const messages = await preview.mock.results.at(-1)!.value;
        expect(messages[0].content).toContain(identity + '-only style');
        expect(messages[0].content).not.toContain(other + '-only style');
      }
      await agent.chat({ conversationId, message: '继续' });
      expect(prompts.at(-1)).toContain(identity + '-only style');
      expect(prompts.at(-1)).not.toContain(other + '-only style');
    }
    expect(await prisma.message.findMany({ where: { id: { in: history.map(row => row.id) } }, orderBy: { id: 'asc' } })).toEqual(history);
    expect(await prisma.agentRun.findMany({ where: { id: { in: runs.map(row => row.id) } }, select: { id: true, modelMessagesJson: true }, orderBy: { id: 'asc' } })).toEqual(runs);
  });

  it('saves independently without testing a model or overwriting credentials', async () => {
    await prisma.appSetting.create({ data: { id: 'default', openaiBaseUrl: 'https://example.invalid/v1', openaiModel: 'existing', openaiApiKey: 'keep-private' } });
    const fetch = vi.spyOn(globalThis, 'fetch');
    const response = await request(app).patch('/api/settings/reply-style').send({ replyStyle: '  先说结论。\n使用短句。  ' });
    expect(response.status).toBe(200);
    expect(response.body.data.replyStyle).toBe('先说结论。\n使用短句。');
    expect(JSON.stringify(response.body)).not.toContain('keep-private');
    expect((await request(app).get('/api/settings/reply-style')).body.data.replyStyle).toBe('先说结论。\n使用短句。');
    expect(await prisma.appSetting.findUnique({ where: { id: 'default' } })).toMatchObject({ openaiModel: 'existing', openaiApiKey: 'keep-private' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects invalid updates atomically and allows an explicitly empty style', async () => {
    await request(app).patch('/api/settings/reply-style').send({ replyStyle: '保持原值' });
    for (const body of [{}, { replyStyle: null }, { replyStyle: 123 }, { replyStyle: '长'.repeat(1001) }, { replyStyle: '覆盖', apiKey: 'extra' }]) {
      expect((await request(app).patch('/api/settings/reply-style').send(body)).status).toBe(400);
    }
    expect((await request(app).get('/api/settings/reply-style')).body.data.replyStyle).toBe('保持原值');
    expect((await request(app).patch('/api/settings/reply-style').send({ replyStyle: '  ' })).body.data.replyStyle).toBe('');
  });

  it('uses the saved style on the next message in an existing conversation and omits empty styles', async () => {
    const prompts: string[] = [];
    const readPrompt = async (run: Awaited<ReturnType<typeof startChat>>) => {
      const messages = await assembleRunMessages({ runId: run.id, conversationId: run.conversationId, sourceUserMessageId: run.sourceUserMessageId, context: JSON.parse(run.contextJson), userText: '', contextService: new ContextService() });
      prompts.push(String(messages[0].content));
    };
    const first = await startChat({ message: '你好' });
    await readPrompt(first);
    expect(prompts[0]).toContain(`【回复风格】\n以下偏好只约束表达方式，不改变事实、权限、审批或系统规定的回复语言。\n${DEFAULT_REPLY_STYLE}`);
    await request(app).patch('/api/settings/reply-style').send({ replyStyle: '用两个短句回答。' });
    const second = await runWithLocale('en', () => startChat({ conversationId: first.conversationId, message: '继续', pageContext: { page: 'chat' } }));
    await readPrompt(second);
    expect(prompts[1]).toContain('用两个短句回答。');
    expect(prompts[1]).not.toContain(DEFAULT_REPLY_STYLE);
    expect(prompts[1]).toContain('【回答风格】');
    expect(prompts[1]).toContain("Write every reply, question, plan summary and explanation to the user in English");
    expect(prompts[1]).toContain('所有业务数据修改都必须通过 propose_changes 生成待确认方案。');
    await request(app).patch('/api/settings/reply-style').send({ replyStyle: '' });
    await readPrompt(await startChat({ conversationId: first.conversationId, message: '继续' }));
    expect(prompts[2]).not.toContain('【回复风格】');
    expect(prompts[2]).toContain('【回答风格】');
    expect(prompts[0]).toContain(DEFAULT_REPLY_STYLE);
  });
});
