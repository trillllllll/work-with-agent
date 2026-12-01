import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { app } from '../../app.js';
import { createOwnerBootstrapToken } from '../security.js';
import { prisma } from '../../infrastructure/prisma.js';
import type { GuidedAction, GuidedFormat, GuidedUnitView } from '../../domain/guided-learning.js';
import { runPracticeJobs, setPracticeModel } from './worker.js';
import { expressMemoryHttp } from '../../../test/express-memory-http.mjs';
const http = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => expressMemoryHttp(app, method, path, body, headers);
let login: Record<string, string> = {};

// These suites create entire synthetic workspaces. Isolate before Prisma or the
// authenticated app imports the datasource so unrelated suites keep their own maps.
await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'dovun-guided-unit-'));
  vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'test.db'));
  vi.stubEnv('DOVUN_DATA_DIR', join(directory, 'runtime'));
});
beforeAll(async () => {
  const { migrateDatabase } = await import('../../db-migrate.js');
  await migrateDatabase(process.env.DATABASE_URL);
}, 180_000);
afterAll(() => vi.unstubAllEnvs());

const apiBase = '/api/v1/learning';
async function post(path: string, body: Record<string, unknown>, status = 200) {
  const r = await http('POST', apiBase + path, body, login);
  expect(r.status, JSON.stringify(r.body.error ?? r.body.code)).toBe(status);
  return r.body.data;
}

async function read(id: string): Promise<GuidedUnitView> {
  const r = await http('GET', apiBase + '/guided/' + id, undefined, login);
  expect(r.status).toBe(200);
  return r.body.data;
}

async function step(unit: GuidedUnitView, action: GuidedAction) {
  const result = await post('/guided/' + unit.session.id + '/step', { action, requestId: randomUUID(), expectedRevision: unit.session.revision });
  return result.unit as GuidedUnitView;
}

async function settle(unit: GuidedUnitView) { await runPracticeJobs(5); return read(unit.session.id); }
let diagnosis = 'misconception', substantive = true, repeat = false;
function model() {
  setPracticeModel({
    complete: async (messages) => {
      const system = String(messages[0].content), input = JSON.parse(String(messages.at(-1)!.content));
      let reply: unknown;
      if (system.includes('GUIDED_LESSON'))
        reply = { lesson: input.node.title === 'B+树范围扫描' ? '先在索引中定位左边界的叶页，再沿叶子链逐页扫描，到超过右边界的键就停止。' : '一个订阅的消费进度在确认成功后前移。' };
      else if (system.includes('VARIATION_REVIEW'))
        reply = { substantive, changedCondition: '故障由连接中断改为双消费者同时接管', changedReasoning: '需要对照确认边界而非仅定位推送顺序' };
      else if (system.includes('DIAGNOSIS'))
        reply = { kind: diagnosis, detail: '缺少确认是谁发出这个条件。' };
      else if (system.includes('GUIDED_QUESTION')) {
        const type = ['coach', 'rebuild'].includes(input.unit.format) ? 'short' : input.unit.format;
        const index = input.node.title === 'B+树范围扫描';
        const originals = [index ? '已在叶页定位区间左端，还需访问哪些页？' : '连接断开后如何判断下一条消息？', '两个消费者接管时由谁决定起点？', '迁移分区和重置订阅先后会改变哪个判断？'];
        const prompt = repeat && input.sourceQuestion ? input.sourceQuestion.question.prompt : (input.purpose === 'retest' ? '订阅所有权转移但仍有未确认消息，如何决定恢复点？' : originals[input.position] ?? '观察另一种边界。');
        reply = {
          question: {
            nodeId: input.node.id, type, prompt, objective: '应用知识作判断', difficulty: 'medium',
            options: type === 'short' ? [] : index ? [{ id: 'A', text: '沿着相连的叶页读到上界' }, { id: 'B', text: '每访问下一个键都回到树根定位' }] : [{ id: 'A', text: '依据已确认的进度' }, { id: 'B', text: '依据收到的次序' }],
            answer: type === 'short' ? (index ? '在叶子链上遍历到范围上界' : '解释推理过程') : type === 'multiple' ? ['A'] : 'A', explanation: index ? '从定位的叶页沿兄弟链遍历到上界' : '已确认的进度决定下一次起点',
            rubric: index ? '要分清树查找和叶链遍历' : '需辨别接收与持久确认', hints: ['先回想边界'], source: { kind: 'model_example', label: '合成案例' },
            ...(input.sourceQuestion ? { variantOfQuestionVersionId: input.sourceQuestion.versionId } : {})
          },
          variation: input.sourceQuestion ? { condition: '场景切换到另一个消费端', reasoning: '必须判断共享确认是否已持久化' } : null,
          visual: { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 30"><circle cx="10" cy="10" r="3" fill="red"/></svg>', conditions: index ? '红点代表范围左端键所在的叶页' : '红点代表已接收的一条消息' }
        };
      }
      else
        reply = { result: 'correct', score: 1, maxScore: 1, explanation: '推理符合条件', strengths: '区分边界', mistakes: [], needsReview: false };
      return { text: JSON.stringify(reply), model: 'synthetic-guided' };
    }
  });
}

async function create(format: GuidedFormat = 'single', newKnowledge = false, title = 'Pulsar') {
  model();
  const stamp = new Date().toISOString();
  const map = await prisma.learningMap.create({ data: { title, createdAt: stamp, updatedAt: stamp } });
  const node = await prisma.learningNode.create({ data: { mapId: map.id, title: title === 'B+树' ? 'B+树范围扫描' : '消息确认边界', kind: 'item', detail: title === 'B+树' ? '叶页之间通过链连接。' : '消费端持久记录已确认的进度。', status: newKnowledge ? 'todo' : 'learning', createdAt: stamp, updatedAt: stamp } });
  const input = { requestId: randomUUID(), nodeId: node.id, mapId: map.id, goal: '应用' + node.title, endCondition: '能解一道场景题', budgetMinutes: 12, intent: newKnowledge ? 'new' : 'practice', timeZone: 'Asia/Shanghai', format };
  const start = await post('/guided/start', input);
  const replay = await post('/guided/start', input);
  expect(replay.unit.session.id).toBe(start.unit.session.id);
  const persisted = await prisma.learningPracticeSession.findUniqueOrThrow({ where: { id: start.unit.session.id } });
  expect(await prisma.learningJob.findUnique({ where: { id: persisted.generationJobId }, select: { sessionId: true } })).toEqual({ sessionId: persisted.id });
  return { map, node, unit: await settle(start.unit) };
}

function submission(u: GuidedUnitView, answer: string | string[]) {
  const i = u.item!;
  return { requestId: randomUUID(), questionVersionId: i.question.versionId, expectedDraftRevision: i.draft.revision, activeAttemptId: i.draft.activeAttemptId, clientAttemptId: randomUUID(), answer };
}

async function answer(u: GuidedUnitView, value: string | string[]) {
  const body = submission(u, value);
  const url = '/practice/items/' + u.item!.id + '/submit';
  const first = await post(url, body);
  const replay = await post(url, body);
  expect(replay.attempt.id).toBe(first.attempt.id);
  return settle(u);
}
async function ownerLogin() {
  const auth = await http('POST', '/api/v1/auth/session', { bootstrapToken: createOwnerBootstrapToken() });
  expect(auth.status, JSON.stringify(auth.body.error)).toBe(200);
  const cookie = auth.headers['set-cookie']!;
  return { cookie: (Array.isArray(cookie) ? cookie[0] : String(cookie)).split(';')[0], 'x-csrf-token': auth.body.data.csrfToken };
}
beforeAll(async () => { login = await ownerLogin(); });
afterEach(() => { vi.useRealTimers(); setPracticeModel(null); diagnosis = 'misconception'; substantive = true; repeat = false; });
describe('native guided learning units', () => {
  it.each(['single', 'multiple', 'boolean', 'short', 'coach', 'rebuild'] as const)('freezes one %s format, restores drafts, submits once and stops at the goal', async (format) => {
    const { unit: initial } = await create(format, false, format === 'short' ? 'B+树' : 'Pulsar');
    const i = initial.item!;
    expect(initial.phase).toBe('question');
    expect(initial.session.items).toHaveLength(1);
    expect(initial.feedback).toBeNull();
    expect(i.question.type).toBe(['rebuild', 'coach'].includes(format) ? 'short' : format);
    expect(i.question.figure?.conditions).toContain('红点');
    expect(JSON.stringify(initial)).not.toContain('已确认的进度决定下一次起点');
    const value = i.question.type === 'multiple' ? ['A'] : i.question.type === 'short' ? (format === 'short' ? '先定位左端的叶页，再沿兄弟链扫描到上界' : '我的判断来自已经确认的进度') : 'A';
    for (const type of ['skip', 'solution'])
      await post('/practice/items/' + i.id + '/events', { requestId: randomUUID(), type, activeAttemptId: i.draft.activeAttemptId }, 409);
    await post('/practice/items/' + i.id + '/draft', { requestId: randomUUID(), activeAttemptId: i.draft.activeAttemptId, expectedDraftRevision: i.draft.revision, answer: value });
    let unit = await read(initial.session.id);
    expect(unit.item!.draft.answer).toEqual(value);
    unit = await step(unit, 'pause');
    expect(unit.phase).toBe('paused');
    unit = await step(unit, 'resume');
    expect(unit.item!.id).toBe(i.id);
    unit = await answer(unit, value);
    expect(unit.feedback?.result).toBe('correct');
    expect(unit.feedback?.answer).toEqual(i.question.type === 'multiple' ? ['A'] : i.question.type === 'short' ? (format === 'short' ? '在叶子链上遍历到范围上界' : '解释推理过程') : 'A');
    expect(unit.session.items).toHaveLength(1);
    unit = await step(unit, 'continue');
    expect(unit.phase).toBe('finished');
  });
  it('takes one adopted specialist version for training, preserving its separate draft, history and schedule',async()=>{
    const map=await prisma.learningMap.create({data:{title:'正式题复用合成主题'}});
    const node=await prisma.learningNode.create({data:{mapId:map.id,kind:'item',title:'恢复订阅位置',detail:'从确认的游标恢复。',status:'learning'}});
    const objective='区分消息收到与确认';
    const options=[{id:'A',text:'使用已确认游标'},{id:'B',text:'使用上次收到的位置'}];
    setPracticeModel({complete:async()=>({text:JSON.stringify({title:'原专项题集',questions:[{nodeId:node.id,type:'single',objective,prompt:'重连时如何判断消费起始点？',
      options,answer:'A',explanation:'按确认游标恢复',rubric:'判断确认边界',hints:['回想持久化时点'],source:{kind:'note',label:node.title},difficulty:'medium'}]})})});
    const created=await post('/practice/generate',{requestId:randomUUID(),mapId:map.id,nodeIds:[node.id],goal:objective,count:1,types:['single']});
    await runPracticeJobs(5);
    const candidate=(await http('GET',apiBase+'/jobs/'+created.job.id,undefined,login)).body.data;
    expect(candidate.state).toBe('succeeded');
    const fixed=(await post('/practice/start',{requestId:randomUUID(),jobId:candidate.id,candidateRevision:candidate.candidateRevision})).session;
    const original=fixed.items[0];
    const saved=await post('/practice/items/'+original.id+'/draft',{requestId:randomUUID(),answer:'B',activeAttemptId:original.draft.activeAttemptId,expectedDraftRevision:original.draft.revision});
    const manual=(await post('/reviews/update',{requestId:randomUUID(),mapId:map.id,nodeId:node.id,policy:'manual',dueAt:'2031-08-06T00:00:00Z'})).review;
    const previousEvents=await prisma.learningReviewEvent.count({where:{reviewId:manual.id}});
    model();
    const start=await post('/guided/start',{requestId:randomUUID(),nodeId:node.id,mapId:map.id,goal:objective,endCondition:'独立判断',budgetMinutes:8,
      intent:'practice',format:'single',timeZone:'Asia/Shanghai'});
    let guided=await settle(start.unit);
    expect(guided.item!.id).not.toBe(original.id);
    expect(guided.session.items).toHaveLength(1);
    expect(guided.item!.question).toEqual(original.question);
    expect(guided.item!.draft).toMatchObject({answer:'',submitted:false});
    expect(guided.item!.selectionReason).toBe('guided_reused_training');
    const issued=await prisma.learningGuidedEvent.findFirstOrThrow({where:{sessionId:guided.session.id,kind:'issued'}});
    expect(JSON.parse(issued.payloadJson)).toMatchObject({purpose:'training',origin:'existing',sourceVersionId:null,variation:null});
    expect(await prisma.learningQuestionVersion.count({where:{nodeId:node.id}})).toBe(1);
    guided=await answer(guided,'B');
    const untouched=(await http('GET',apiBase+'/practice/sessions/'+fixed.id,undefined,login)).body.data.items[0];
    expect(untouched.draft).toEqual(saved.draft);
    expect(untouched.attempts).toHaveLength(0);
    const track=async(kind:string)=>(await http('GET',apiBase+'/practice/history?mapId='+map.id+'&track='+kind,undefined,login)).body.data.items;
    expect(await track('practice')).toHaveLength(0);
    expect(await track('guided')).toMatchObject([{sessionId:guided.session.id,id:guided.item!.draft.activeAttemptId,answer:'B'}]);
    const review=await prisma.learningReviewItem.findUniqueOrThrow({where:{id:manual.id}});
    expect(review.revision).toBe(manual.revision);expect(review.dueAt).toBe(manual.dueAt);
    expect(await prisma.learningReviewEvent.count({where:{reviewId:manual.id}})).toBe(previousEvents);
    await post('/practice/generate',{requestId:randomUUID(),mapId:map.id,nodeIds:[node.id],mode:'wrong',count:1,types:['single']},400);
  });
  it('teaches and quizzes a B+ tree range scan with subject-specific choices', async () => {
    let { unit } = await create('multiple', true, 'B+树');
    expect(unit.lesson).toContain('叶子链');
    unit = await settle(await step(unit, 'continue'));
    expect(unit.item!.question.options.map(o => o.text)).toEqual(['沿着相连的叶页读到上界', '每访问下一个键都回到树根定位']);
    unit = await answer(unit, ['A']);
    expect(unit.feedback?.explanation).toContain('叶页');
  });
  it('recognizes a lesson only after visible receipt or explicit continuation, including ending directly from the card', async () => {
    const { unit } = await create('single', true);
    const events = () => prisma.learningGuidedEvent.count({ where: { sessionId: unit.session.id, kind: 'lesson' } });
    expect(await events()).toBe(0);
    expect((await read(unit.session.id)).lessonEventId).toBe(unit.lessonEventId);
    expect(await events()).toBe(0);
    const path = '/guided/' + unit.session.id + '/step';
    await post(path, { action: 'view_lesson', lessonEventId: 'wrong', requestId: randomUUID(), expectedRevision: unit.session.revision }, 409);
    const visible = { action: 'view_lesson', lessonEventId: unit.lessonEventId, requestId: randomUUID(), expectedRevision: unit.session.revision };
    await post(path, visible);
    await post(path, visible);
    const ended = await post(path, { ...visible, action: 'finish', requestId: randomUUID() });
    expect(ended.unit.phase).toBe('finished');
    expect(await events()).toBe(1);
    const second = await create('single', true);
    await post('/guided/' + second.unit.session.id + '/step', { action: 'pause', lessonEventId: second.unit.lessonEventId, requestId: randomUUID(), expectedRevision: second.unit.session.revision });
    expect(await prisma.learningGuidedEvent.count({ where: { sessionId: second.unit.session.id, kind: 'lesson' } })).toBe(1);
  });
  it('teaches new content before issuing, then adapts from the wrong answer with at most two correction rounds', async () => {
    let { unit } = await create('single', true);
    expect(unit.phase).toBe('lesson');
    expect(unit.item).toBeNull();
    unit = await settle(await step(unit, 'continue'));
    for (let n = 0; n < 3; n++) {
      const original = unit.item!.question.versionId;
      unit = await answer(unit, 'B');
      expect(unit.feedback).toMatchObject({ result: 'incorrect', diagnosis: '缺少确认是谁发出这个条件。' });
      expect(unit.session.items.length).toBe(n + 1);
      unit = await settle(await step(unit, 'continue'));
      if (n === 2) {
        expect(unit.phase).toBe('finished');
        break;
      }
      expect(unit.phase).toBe('lesson');
      unit = await settle(await step(unit, 'continue'));
      expect(unit.item!.question.variantOfQuestionVersionId).toBe(original);
      expect(unit.rounds).toBe(n + 1);
    }
  });
  it.each(['ambiguous', 'untaught'])('holds %s out of wrong/retention evidence', async (kind) => {
    diagnosis = kind;
    let { unit } = await create();
    unit = await answer(unit, 'B');
    expect(unit.feedback?.result).toBe('unresolved');
    expect(unit.item!.attempts[0].grade?.score).toBeNull();
    unit = await settle(await step(unit, 'continue'));
    expect(unit.phase).toBe(kind === 'ambiguous' ? 'finished' : 'lesson');
  });
  it('preserves frozen figure and raw first answer when retrying, and will not advance from an obsolete grade', async () => {
    let { unit } = await create();
    const first = unit.item!;
    unit = await answer(unit, 'B');
    await post('/practice/items/' + first.id + '/retry', { requestId: randomUUID(), expectedDraftRevision: unit.item!.draft.revision });
    unit = await read(unit.session.id);
    expect(unit.item!.question).toEqual(first.question);
    expect(unit.item!.draft.attemptNo).toBe(2);
    unit = await answer(unit, 'A');
    expect(unit.item!.attempts.map(a => a.answer)).toEqual(['B', 'A']);
    const latest = unit.item!.attempts.at(-1)!;
    await post('/practice/attempts/' + latest.id + '/regrade', { requestId: randomUUID(), reason: '重新检查条件' });
    unit = await read(unit.session.id);
    expect(unit.phase).toBe('grading');
    expect(unit.feedback).toBeNull();
    await post('/guided/' + unit.session.id + '/step', { action: 'continue', requestId: randomUUID(), expectedRevision: unit.session.revision }, 409);
    unit = await settle(unit);
    expect(unit.item!.attempts.at(-1)!.grades).toHaveLength(2);
  });
  it('keeps a midnight correction in its original unit and recognizes an independently verified variant in a later unit', async () => {
    // Simulate adjacent Shanghai study days; login remains valid throughout.
    const anchor = new Date();
    anchor.setUTCDate(anchor.getUTCDate() - 2);
    anchor.setUTCHours(15, 58, 0, 0);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(anchor);
    let { unit, map, node } = await create('single', true);
    unit = await settle(await step(unit, 'continue'));
    unit = await answer(unit, 'B');
    const originalSession = unit.session.id;
    const originalVersion = unit.item!.question.versionId;
    unit = await settle(await step(unit, 'continue'));
    expect(unit.phase).toBe('lesson');
    await post('/guided/' + originalSession + '/step', {
      requestId: randomUUID(), action: 'view_lesson', lessonEventId: unit.lessonEventId, expectedRevision: unit.session.revision,
    });
    unit = await settle(await step(unit, 'continue'));
    const frozen = unit.item!;
    expect(frozen.question.variantOfQuestionVersionId).toBe(originalVersion);
    vi.setSystemTime(anchor.getTime() + 4 * 60000); // 00:02 Asia/Shanghai
    const resumed = await read(originalSession);
    expect(resumed.item?.id).toBe(frozen.id);
    expect(resumed.item?.question.versionId).toBe(frozen.question.versionId);

    const body = submission(resumed, 'A');
    const submitUrl = apiBase + '/practice/items/' + frozen.id + '/submit';
    // Discard the response after the server committed it. A freshly authenticated
    // client retries the identical request without using any data from that response.
    await http('POST', submitUrl, body, login);
    expect(await prisma.learningAttempt.count({where:{itemId:frozen.id,clientAttemptId:body.clientAttemptId}})).toBe(1);
    const other = await ownerLogin();
    expect(other.cookie).not.toBe(login.cookie);
    const replay = await http('POST', submitUrl, body, other);
    expect(replay.status).toBe(200);
    unit = await settle(resumed);
    expect(unit.session.id).toBe(originalSession);
    const attempts = unit.item!.attempts;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({id:replay.body.data.attempt.id,answer:'A',gradingState:'succeeded'});
    expect(attempts[0].grades).toHaveLength(1);
    expect(unit.session.items[0].attempts.map(a=>a.answer)).toEqual(['B']);
    unit = await step(unit, 'continue');
    const summary = async (id: string) => (await http('GET', apiBase + '/guided/units/' + id + '/settlement', undefined, login)).body.data;
    expect(await summary(unit.session.id)).toMatchObject({ trainingPassed: 1, crossDayPassed: 0, submitted: 2 });
    vi.setSystemTime(anchor.getTime() + 86400000 + 4 * 60000);
    const next = await post('/guided/start', {
      requestId: randomUUID(), mapId: map.id, nodeId: node.id, goal: '讲解前检查确认边界',
      endCondition: '独立应用', budgetMinutes: 8, intent: 'review', format: 'single', timeZone: 'Asia/Shanghai'
    });
    let review = await settle(next.unit);
    expect(review.session.id).not.toBe(unit.session.id);
    expect(review.phase).toBe('question');
    expect(review.item!.question.variantOfQuestionVersionId).toBe(unit.item!.question.versionId);
    review = await answer(review, 'A');
    review = await step(review, 'continue');
    expect(await summary(review.session.id)).toMatchObject({ preTeachingAttempts: 1, crossDayPassed: 1, trainingPassed: 0 });
  });
  it('ends a correct answer obtained with a hint as training without automatic independent completion', async () => {
    let { unit } = await create();
    const item = unit.item!;
    await post('/practice/items/' + item.id + '/events', { requestId: randomUUID(), activeAttemptId: item.draft.activeAttemptId, type: 'hint' });
    unit = await answer(unit, 'A');
    unit = await step(unit, 'continue');
    expect((await http('GET', apiBase + '/guided/units/' + unit.session.id + '/settlement', undefined, login)).body.data.outcome).toBe('partial');
  });
  it('keeps native practice navigation, generation and retry from bypassing the single current step', async () => {
    let { unit } = await create();
    const sid = unit.session.id, i = unit.item!;
    await post('/practice/sessions/' + sid + '/update', { requestId: randomUUID(), expectedRevision: unit.session.revision, state: 'finished' }, 409);
    await post('/practice/items/' + i.id + '/retry', { requestId: randomUUID(), expectedDraftRevision: i.draft.revision }, 409);
    unit = await answer(unit, 'B');
    unit = await step(unit, 'continue');
    const generation = await prisma.learningJob.findFirstOrThrow({ where: { sessionId: sid, state: 'queued', kind: 'guided_lesson' } });
    await post('/jobs/' + generation.id + '/cancel', { requestId: randomUUID() }, 409);
    await post('/practice/items/' + i.id + '/retry', { requestId: randomUUID(), expectedDraftRevision: unit.item!.draft.revision }, 409);
    unit = await step(await settle(unit), 'finish');
    expect(unit.phase).toBe('finished');
    await post('/practice/items/' + i.id + '/draft', { requestId: randomUUID(), activeAttemptId: i.draft.activeAttemptId, expectedDraftRevision: i.draft.revision, answer: 'B' }, 409);
  });
  it('returns the same persisted active item through the archive launcher, plan, and study briefing',async()=>{
    const {map,node,unit}=await create();
    const get=async(path:string)=>(await http('GET',apiBase+path,undefined,login)).body.data;
    const current=await get('/guided?mapId='+map.id);
    const plan=await get('/guided/plan?mapId='+map.id+'&timeZone=Asia%2FShanghai');
    const brief=await get('/maps/'+map.id+'/briefing');
    expect(plan.goal.nodeId).toBe(node.id);
    expect(plan.guidedUnit?.sessionId).toBe(unit.session.id);
    expect(brief.guidedUnit.sessionId).toBe(unit.session.id);
    expect(current.unit.item.id).toBe((await read(brief.guidedUnit.sessionId)).item?.id);
    expect(brief.sessions.find((s:{id:string})=>s.id===unit.session.id)).toBeUndefined();
  });
  it('records actual visible chat output in the new unit when the learner asked in the previous unit',async()=>{
    const {AgentService}=await import('../../agent.js');
    const anchor=new Date(); anchor.setUTCDate(anchor.getUTCDate()-2); anchor.setUTCHours(15,59,57,0);
    vi.useFakeTimers({toFake:['Date']}); vi.setSystemTime(anchor);
    const {unit,map,node}=await create();
    const first=await answer(unit,'A');
    let current:GuidedUnitView|undefined;
    const requestKey=randomUUID();
    const agent=new AgentService({stream:async function*(){
      // The actual user_context event has already been persisted when the model starts.
      await step(first,'continue');
      vi.setSystemTime(anchor.getTime()+5000);
      const next=await post('/guided/start',{requestId:randomUUID(),mapId:map.id,nodeId:node.id,goal:'检验恢复点',
        endCondition:'独立应用',budgetMinutes:8,intent:'review',format:'single',timeZone:'Asia/Shanghai'});
      current=await settle(next.unit);
      expect(current.phase).toBe('question');
      yield {text:'先区分已接收和已持久化的确认。'};
    }} as never);
    const attachment={id:randomUUID(),kind:'draft',title:node.title,text:'想知道确认边界',unsaved:false,learningMapId:map.id,learningNodeId:node.id,learningIntent:'explain'};
    const context={schemaVersion:3,page:'learning',scope:{kind:'all'},taskId:null,materialId:null,selectedTaskIds:[],taskFilter:null,timeZone:'Asia/Shanghai',referencedApprovalId:null,label:'学习',section:null,mode:'follow',taskRevision:null,materialRevision:null,selectedMaterialIds:[],pageState:{},attachments:[attachment]};
    const chat=await agent.chat({identityId:'study',learningMapId:map.id,requestKey,message:'解释上道题的确认边界',context});
    expect(chat.events.some(e=>e.type==='message_delta')).toBe(true);
    const run=await prisma.agentRun.findUniqueOrThrow({where:{requestKey}});
    expect(run.createdAt<current!.session.createdAt).toBe(true);
    const exposure=await prisma.learningGuidedEvent.findMany({where:{sessionId:current!.session.id,kind:{in:['lesson','chat_exposure_uncertain']}}});
    expect(exposure.map(e=>[e.kind,JSON.parse(e.payloadJson).sourceMessageId])).toEqual([['chat_exposure_uncertain',run.sourceUserMessageId]]);
    await answer(current!,'A');
    const settlement=(await http('GET',apiBase+'/guided/units/'+current!.session.id+'/settlement',undefined,login)).body.data;
    expect(settlement.crossDayPassed).toBe(0);expect(settlement.preTeachingAttempts).toBe(0);
  });
  it('stops on budget without forcing new questions and preserves answers', async () => {
    let { unit } = await create();
    unit = await answer(unit, 'B');
    await prisma.learningGuidedEvent.updateMany({ where: { sessionId: unit.session.id, kind: 'started' }, data: { createdAt: new Date(Date.now() - 13 * 60000).toISOString() } });
    unit = await read(unit.session.id);
    expect(unit.budgetReached).toBe(true);
    unit = await step(unit, 'continue');
    expect(unit.phase).toBe('finished');
    expect(unit.session.items).toHaveLength(1);
  });
  it.each(['literal duplicate', 'semantic duplicate'])('rejects a %s before publishing a new question', async (kind) => {
    let { unit } = await create();
    unit = await answer(unit, 'B');
    unit = await settle(await step(unit, 'continue'));
    expect(unit.phase).toBe('lesson');
    repeat = kind === 'literal duplicate';
    substantive = false;
    unit = await settle(await step(unit, 'continue'));
    expect(unit.phase).toBe('generation_failed');
    expect(unit.session.items).toHaveLength(1);
    substantive = true;
    repeat = false;
    unit = await settle(await step(unit, 'retry_generation'));
    expect(unit.phase).toBe('question');
    expect(unit.session.items).toHaveLength(2);
  });
});

it('preserves the submitted guided answer when a joint note and figure proposal is rejected, then applies only after approval', async () => {
  const { AgentService } = await import('../../agent.js');
  const { CommandService } = await import('../commands.js');
  const { ownerActor } = await import('../security.js');
  const { map, node, unit } = await create('short');
  const original = '我先看这个订阅已经持久确认到哪里，再判断接管后的恢复点。';
  const graded = await answer(unit, original);
  const finished = await step(graded, 'finish');
  const history = () => http('GET', apiBase + '/practice/history?track=guided&sessionId=' + finished.session.id, undefined, login);
  const originalHistory = (await history()).body.data.items;
  expect(originalHistory).toMatchObject([{answer:original,grade:{result:'correct'}}]);
  const source = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 50"><g data-node-id="'+node.id+'"><rect width="80" height="30"/><text x="4" y="20">确认边界</text></g></svg>';
  await new CommandService().submit(ownerActor,{requestId:randomUUID(),commands:[{kind:'learning.figure.save',input:{mapId:map.id,svg:source}}]});
  const note = () => prisma.learningNode.findUniqueOrThrow({where:{id:node.id}});
  const figure = () => prisma.learningFigure.findUniqueOrThrow({where:{mapId:map.id}});
  const beforeNote = await note(), beforeFigure = await figure();
  const revisedNote = beforeNote.detail + '\n' + original;
  const updatedFigure = beforeFigure.svg.replace('确认边界</text>', '确认边界与恢复点</text>');
  expect(updatedFigure).not.toBe(beforeFigure.svg);
  const operations = [
    {family:'learning',args:{action:'node_update',nodeId:node.id,expectedNodeRevision:beforeNote.revision,detail:revisedNote}},
    {family:'learning',args:{action:'figure_save',mapId:map.id,expectedFigureRevision:beforeFigure.revision,svg:updatedFigure}},
  ];
  async function propose() {
    const agent = new AgentService({stream:async function*(messages:import('../../agent.js').ModelMessage[]){
      const outputs = messages.filter(message=>message.role==='tool').map(message=>String(message.content));
      if (!outputs.some(text=>text.includes('"toolName":"learning_read"')))
        yield {toolCalls:[{id:randomUUID(),name:'learning_read',arguments:{action:'practice_history',sessionId:finished.session.id,track:'guided'}}]};
      else if (!outputs.some(text=>text.includes('"toolName":"propose_changes"')))
        yield {toolCalls:[{id:randomUUID(),name:'propose_changes',arguments:{summary:'在本单元原答基础上补充知识笔记与既有主图',operations}}]};
      else yield {text:'本轮结束。'};
    }} as never);
    const response = await agent.chat({identityId:'study',learningMapId:map.id,message:'核对这轮作答，将笔记与主图补充合在一份提议。',requestKey:randomUUID()});
    expect(response.events.find(e=>e.type==='tool_result' && e.toolName==='learning_read')).toMatchObject({result:{success:true}});
    const pending = response.events.find(e=>e.type==='approval_required');
    expect(pending).toBeDefined();
    const event = pending as unknown as {approvalId:string;proposalRevision:number;previewHash:string;review:{entities:Array<{entityType:string}>}};
    expect(event.review.entities.map(e=>e.entityType)).toEqual(expect.arrayContaining(['learning_node','learning_figure']));
    return {agent,id:event.approvalId,decision:{expectedProposalRevision:event.proposalRevision,previewHash:event.previewHash}};
  }
  const first = await propose();
  expect(await note()).toEqual(beforeNote);
  expect(await figure()).toEqual(beforeFigure);
  await first.agent.reject(first.id,first.decision);
  expect(await note()).toEqual(beforeNote);
  expect(await figure()).toEqual(beforeFigure);
  expect((await history()).body.data.items).toEqual(originalHistory);
  const second = await propose();
  expect(await note()).toEqual(beforeNote);
  expect((await second.agent.approve(second.id,second.decision)).outcome.status).toBe('executed');
  expect(await note()).toMatchObject({detail:revisedNote,status:beforeNote.status,revision:beforeNote.revision+1});
  const saved = await figure();
  expect(saved.id).toBe(beforeFigure.id);
  expect(saved.revision).toBe(beforeFigure.revision+1);
  expect(saved.svg).toContain('确认边界与恢复点');
  expect(JSON.parse(saved.nodeIdsJson)).toEqual([node.id]);
  expect((await history()).body.data.items).toEqual(originalHistory);
});
