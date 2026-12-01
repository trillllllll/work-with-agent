import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { prisma } from '../../infrastructure/prisma.js';
import { executeBuiltinTool } from '../../agent/builtin-tools.js';
import { builtinToolDefinitions } from '../../agent/capabilities.js';
import { contextFromRequest } from '../../agent/chat-context.js';
import { internalActor, ownerActor } from '../security.js';
import { adjustGuidedReview, guidedReviews, guidedSettlement, recordGuidedReferenceExposure, registerGuidedArtifact } from './guided-evidence.js';
import { refreshReviewForQuestion } from './reviews.js';
import { practiceHistory, practiceReviews, readPracticeJob } from './read.js';
import { resolveSubmittedAssistance } from './assistance.js';


// These suites create entire synthetic workspaces. Isolate before Prisma or the
// authenticated app imports the datasource so unrelated suites keep their own maps.
await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'dovun-guided-evidence-'));
  vi.stubEnv('DATABASE_URL', 'file:' + join(directory, 'test.db'));
  vi.stubEnv('DOVUN_DATA_DIR', join(directory, 'runtime'));
});
beforeAll(async () => {
  const { migrateDatabase } = await import('../../db-migrate.js');
  await migrateDatabase(process.env.DATABASE_URL);
}, 180_000);
afterAll(() => vi.unstubAllEnvs());

const ownerId = ownerActor.id;
const zone = 'Asia/Shanghai';
async function fixture(title = 'Pulsar 合成节点') {
  const map = await prisma.learningMap.create({ data: { id: randomUUID(), title } });
  const node = await prisma.learningNode.create({ data: { mapId: map.id, kind: 'item', title, status: 'learning' } });
  let counter = 0;
  async function submit(stamp: string, options: {
    sessionId?: string; sourceVersionId?: string; lessonAt?: string; issuedAt?: string; issue?: boolean;
    incorrect?: boolean; assisted?: boolean; samePrompt?: boolean; mode?: string; noVariation?: boolean; noVerdict?: boolean;
    attemptNo?: number; format?: 'training' | 'retest' | 'correction';
  } = {}) {
    const issueAt = options.issuedAt ?? new Date(Date.parse(stamp) - 60_000).toISOString();
    const sessionId = options.sessionId ?? randomUUID();
    if (!options.sessionId) await prisma.learningPracticeSession.create({ data: { id: sessionId, ownerId, mapId: map.id, mapTitle: title,
      generationJobId: sessionId, mode: options.mode ?? 'guided', configJson: JSON.stringify({mapId:map.id,nodeIds:[node.id],
        guided:{nodeId:node.id,nodeTitle:title,goal:'应用'+title,endCondition:'独立应用',budgetMinutes:10,intent:'review',format:'single',timeZone:zone}}),
      createdAt: issueAt, updatedAt: stamp } });
    const versionId = randomUUID(), questionId = randomUUID(), attemptId = randomUUID(), gradeId = randomUUID(), itemId = randomUUID();
    const scene = ['选择 broker 所有权', '消费者故障后恢复游标', '迁移 bundle 后重新定位', '跨机房定位故障', '对比磁盘与内存数据', '判断新增负载的分配', '分区写入顺序', '重新部署后的消费进度'];
    let prompt = scene[counter++ % scene.length];
    if (options.samePrompt && options.sourceVersionId) {
      const original = await prisma.learningQuestionVersion.findUniqueOrThrow({ where: { id: options.sourceVersionId } });
      prompt = JSON.parse(original.contentJson).prompt;
    }
    const question = { type: 'single', prompt, source: { kind: 'model_example', label: '合成题目' }, options: [{ id: 'a', text: '选项甲' }, { id: 'b', text: '选项乙' }],
      answer: 'a', explanation: '合成解析', rubric: '合成标准', difficulty: 'medium', objective: title, hints: [], nodeId: node.id, variantOfQuestionVersionId: options.sourceVersionId };
    await prisma.learningQuestion.create({ data: { id: questionId, mapId: map.id, nodeId: node.id, currentVersionId: versionId, createdAt: stamp } });
    await prisma.learningQuestionVersion.create({ data: { id: versionId, questionId, nodeId: node.id, nodeTitle: title,
      contentJson: JSON.stringify(question), promptVersion: 'fixture', createdAt: issueAt } });
    const position = await prisma.learningPracticeItem.count({ where: { sessionId } });
    await prisma.learningPracticeItem.create({ data: { id: itemId, sessionId, questionVersionId: versionId, position, selectionReason: 'fixture' } });
    await prisma.learningAnswerDraft.create({ data: {itemId,activeAttemptId:attemptId,attemptNo:options.attemptNo??1,
      submitted:true,answerJson:'"a"',updatedAt:stamp} });
    async function event(kind: string, at: string, payload: object, withAttempt = false) {
      const sequence = await prisma.learningGuidedEvent.count({ where: { sessionId } }) + 1;
      return prisma.learningGuidedEvent.create({ data: { id: randomUUID(), sessionId, nodeId: node.id, sequence, kind, itemId, questionVersionId: versionId,
        attemptId: withAttempt ? attemptId : null, payloadJson: JSON.stringify(payload), createdAt: at } });
    }
    if (options.issue !== false && options.mode !== 'knowledge') {
      if (options.lessonAt) await event('lesson', options.lessonAt, { lesson: '简短说明' });
      await event('issued', issueAt, { purpose: options.format ?? (options.sourceVersionId ? 'retest' : 'training'), sourceVersionId: options.sourceVersionId,
        ...(options.sourceVersionId && !options.noVerdict ? {variationReview:{promptVersion:'guided-variation-review-v1',substantive:true,model:'synthetic'}} : {}),
        variation: options.sourceVersionId && !options.noVariation ? '从故障恢复切换到重新寻址；判断所有权变化' : null,
        learningDay: new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(issueAt)) });
    }
    await prisma.learningAttempt.create({ data: { id: attemptId, ownerId, itemId, questionVersionId: versionId, attemptNo: options.attemptNo ?? 1,
      clientAttemptId: randomUUID(), answerJson: JSON.stringify(options.incorrect ? 'b' : 'a'), submittedAt: stamp, gradingState: 'succeeded',
      currentGradeId: gradeId, assisted: options.assisted } });
    await prisma.learningGrade.create({ data: { id: gradeId, attemptId, version: 1, method: 'rule', state: 'succeeded', result: options.incorrect ? 'incorrect' : 'correct',
      score: options.incorrect ? 0 : 1, maxScore: 1, explanation: '合成解析', strengths: '', mistakesJson: options.incorrect ? '["定位故障原因"]' : '[]', promptVersion: 'fixture', createdAt: stamp } });
    const refresh = (key=randomUUID() as string) => prisma.$transaction(tx => refreshReviewForQuestion(tx, ownerId, questionId, key));
    await refresh();
    return { sessionId, questionId, versionId, attemptId, itemId, gradeId, event, refresh };
  }
  const review = async () => (await guidedReviews({ mapId: map.id })).items[0];
  return { node, map, submit, review };
}

it('advances 1/3/7/14/30 calendar days from actual separate verified units, preserving manual dates and specialist history', async () => {
  const f = await fixture();
  const legacy = await f.submit('2031-01-01T07:00:00Z', { mode: 'knowledge', incorrect: true });
  expect((await practiceReviews({ mapId: f.map.id })).items[0].questionId).toBe(legacy.questionId);
  expect(await f.review()).toBeUndefined();
  let source = await f.submit('2031-01-02T06:00:00Z');
  expect(await f.review()).toMatchObject({ stage: 0, dueDay: '2031-01-03' });
  for (const [idx, [actual, due]] of [
    ['2031-01-04', '2031-01-05'], ['2031-01-07', '2031-01-10'], ['2031-01-12', '2031-01-19'],
    ['2031-01-20', '2031-02-03'], ['2031-02-08', '2031-03-10'],
  ].entries()) {
    source = await f.submit(actual + 'T04:00:00Z', { sourceVersionId: source.versionId });
    expect(await f.review()).toMatchObject({ stage: idx + 1, lastVerifiedDay: actual, dueDay: due });
  }
  expect((await practiceHistory({ mapId: f.map.id })).items.map(x=>x.id)).toEqual([legacy.attemptId]);
  expect((await practiceHistory({ mapId: f.map.id, track: 'guided' })).items).toHaveLength(6);
  expect((await practiceReviews({ mapId: f.map.id })).items).toHaveLength(1);
  expect((await guidedReviews({})).items.some(row=>row.nodeId===f.node.id)).toBe(true);
  await prisma.learningMap.update({where:{id:f.map.id},data:{deletedAt:'2031-03-01T12:00:00Z'}});
  expect((await guidedReviews({})).items.some(row=>row.nodeId===f.node.id)).toBe(false);
});

it('rejects midnight in the same unit, same-day units, prior teaching, assistance, repeats and missing variation metadata', async () => {
  const f = await fixture('合成主题：缓存一致性');
  const prior = await f.submit('2032-05-01T15:58:00Z', { lessonAt: '2032-05-01T15:55:00Z' });
  const midnight = await f.submit('2032-05-01T16:02:00Z', { sessionId: prior.sessionId, sourceVersionId: prior.versionId, issuedAt: '2032-05-01T15:59:00Z' });
  expect(await f.review()).toMatchObject({ stage: 0 });
  expect(await guidedSettlement(midnight.sessionId)).toMatchObject({ trainingPassed: 2, crossDayPassed: 0 });
  await f.submit('2032-05-01T23:08:00Z', { sourceVersionId: midnight.versionId });
  await f.submit('2032-05-03T06:00:00Z', { sourceVersionId: prior.versionId, lessonAt: '2032-05-03T05:40:00Z' });
  await f.submit('2032-05-04T06:00:00Z', { sourceVersionId: prior.versionId, assisted: true });
  await f.submit('2032-05-05T06:00:00Z', { sourceVersionId: prior.versionId, attemptNo: 2 });
  await f.submit('2032-05-06T06:00:00Z', { sourceVersionId: prior.versionId, noVariation: true });
  await f.submit('2032-05-07T06:00:00Z', { sourceVersionId: prior.versionId, samePrompt: true });
  await f.submit('2032-05-08T06:00:00Z', { sourceVersionId: prior.versionId, issue: false });
  expect(await f.review()).toMatchObject({ stage: 0, lastVerifiedDay: null });
  const unverified=await f.submit('2032-05-08T14:00:00Z',{sourceVersionId:prior.versionId,noVerdict:true});
  expect((await guidedSettlement(unverified.sessionId)).crossDayPassed).toBe(0);
  const valid = await f.submit('2032-05-09T06:00:00Z', { sourceVersionId: prior.versionId });
  expect(await guidedSettlement(valid.sessionId)).toMatchObject({ crossDayPassed: 1, trainingPassed: 0 });
});

it('recomputes late aid, disputed and corrected grades without changing a manual date, lost receipt retry or old evidence', async () => {
  const f = await fixture();
  const base = await f.submit('2031-04-01T01:00:00Z');
  const verified = await f.submit('2031-04-02T01:00:00Z', { sourceVersionId: base.versionId });
  const before = await f.review();
  expect(before.stage).toBe(1);
  const edit = { requestId: randomUUID(), expectedRevision: before.revision, paused: true, dueDay: '2031-05-15' };
  const first = await adjustGuidedReview(f.node.id, edit);
  expect(await adjustGuidedReview(f.node.id, edit)).toEqual(first);
  await expect(adjustGuidedReview(f.node.id, { ...edit, requestId: randomUUID() })).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
  await verified.event('excluded', '2031-04-02T01:03:00Z', { reason: 'ambiguous', gradeId: verified.gradeId }, true);
  await verified.refresh();
  expect((await practiceHistory({sessionId:verified.sessionId})).items[0]).toMatchObject({guidedExclusion:'ambiguous',grade:{result:'correct'}});
  expect(await f.review()).toMatchObject({ stage: 0, dueDay: edit.dueDay, paused: true });
  const newGrade = await prisma.learningGrade.create({ data: { id: randomUUID(), attemptId: verified.attemptId, version: 2, method: 'model', state: 'succeeded', result: 'correct',
    score: 1, maxScore: 1, explanation: '人工发起重判', strengths: '', mistakesJson: '[]', promptVersion: 'fixture', createdAt: '2031-04-03T00:00:00Z' } });
  await prisma.learningAttempt.update({ where: { id: verified.attemptId }, data: { gradingVersion: 2, currentGradeId: newGrade.id } });
  await verified.refresh();
  expect((await practiceHistory({sessionId:verified.sessionId})).items[0]).not.toHaveProperty('guidedExclusion');
  expect(await f.review()).toMatchObject({ stage: 1, dueDay: edit.dueDay, lastGradeId: newGrade.id });
  const message = randomUUID();
  const eventData = { ownerId, itemId: verified.itemId, activeAttemptId: verified.attemptId, createdAt: '2031-04-03T01:00:00Z' };
  await prisma.learningPracticeEvent.create({ data: { ...eventData, id: randomUUID(), type: 'submission_snapshot', eventKey: 'submission:' + verified.attemptId,
    payloadJson: JSON.stringify({ assisted: false, solutionViewed: false, pendingSources: [message] }) } });
  await prisma.learningPracticeEvent.create({ data: { ...eventData, id: randomUUID(), type: 'assistance_delivered', sourceMessageId: message, eventKey: randomUUID() } });
  await prisma.$transaction(tx => resolveSubmittedAssistance(tx, verified.itemId, message, 'late:' + message));
  const after = await f.review();
  expect(after).toMatchObject({ stage: 0, suggestedDueDay: '2031-04-02', paused: true, manualDueDay: edit.dueDay });
  expect((await adjustGuidedReview(f.node.id, { requestId: randomUUID(), expectedRevision: after.revision, paused: false, automatic: true })).review.dueDay).toBe('2031-04-02');
  expect(await prisma.learningGrade.count({ where: { attemptId: verified.attemptId } })).toBe(2);
  const record = await prisma.guidedNodeReview.findUniqueOrThrow({ where: { ownerId_nodeId: { ownerId, nodeId: f.node.id } } });
  expect(await prisma.guidedNodeReviewEvent.count({ where: { reviewId: record.id } })).toBeGreaterThan(4);
});

it('keeps user-attested engineering evidence, partial activity and actual saved answers separate', async () => {
  const f = await fixture();
  const first = await f.submit('2031-02-01T01:00:00Z', { incorrect: true });
  await first.event('finished','2031-02-01T01:02:00Z',{reason:'user'});
  await prisma.learningPracticeSession.update({where:{id:first.sessionId},data:{state:'finished'}});
  expect(await guidedSettlement(first.sessionId)).toMatchObject({ outcome:'partial', durationMinutes:null, submitted:1, crossDayPassed:0, engineering:[], blockers:['定位故障原因'] });
  const input={ requestId:randomUUID(),title:'本地复现实验记录',reference:'experiments/receipt.log#L30',observedResult:'重连后起始位置与实验预期一致',authorship:'learner',confirmed:true };
  await expect(registerGuidedArtifact(first.sessionId,{...input,authorship:'ai'})).rejects.toThrow();
  await expect(registerGuidedArtifact(first.sessionId,{...input,reference:'已经完成'})).rejects.toThrow();
  await expect(registerGuidedArtifact(first.sessionId,input,internalActor)).rejects.toMatchObject({status:403});
  const registered=await registerGuidedArtifact(first.sessionId,input);
  expect(await registerGuidedArtifact(first.sessionId,input)).toEqual(registered);
  expect(await guidedSettlement(first.sessionId)).toMatchObject({outcome:'partial',saved:{attempts:1,artifacts:1},engineering:[{reference:input.reference}],trainingPassed:0});
});

it('keeps uncertain chat out of both independent retests and learning-day anchors, without retroactive post-answer exposure', async () => {
  const f=await fixture();
  const base=await f.submit('2033-02-01T06:00:00Z');
  const tested=await f.submit('2033-02-02T06:00:00Z',{sourceVersionId:base.versionId});
  await tested.event('chat_exposure_uncertain','2033-02-02T06:01:00Z',{});
  await tested.refresh();
  expect(await f.review()).toMatchObject({stage:1});
  await tested.event('chat_exposure_uncertain','2033-02-02T05:59:00Z',{});
  await tested.refresh();
  expect(await f.review()).toMatchObject({stage:0});
  expect(await guidedSettlement(tested.sessionId)).toMatchObject({crossDayPassed:0,preTeachingAttempts:0});
  // Old specialist dates and a merely uncertain chat do not establish a prior guided learning day.
  const old=await fixture();
  const legacy=await old.submit('2033-02-01T06:00:00Z',{mode:'knowledge'});
  const incomplete=await old.submit('2033-02-01T07:00:00Z',{issue:false});
  await incomplete.event('chat_exposure_uncertain','2033-02-01T07:01:00Z',{});
  const first=await old.submit('2033-02-02T06:00:00Z',{sourceVersionId:legacy.versionId});
  expect(await guidedSettlement(first.sessionId)).toMatchObject({crossDayPassed:0});
});

it('updates a finished summary from the final effective answer while retaining earlier disputed activity',async()=>{
  const f=await fixture();
  const old=await f.submit('2033-06-01T02:00:00Z',{incorrect:true});
  await old.event('excluded','2033-06-01T02:01:00Z',{reason:'untaught'},true);
  const pass=await f.submit('2033-06-01T02:10:00Z',{sessionId:old.sessionId,format:'correction'});
  await pass.event('finished','2033-06-01T02:11:00Z',{reason:'goal'});
  await prisma.learningPracticeSession.update({where:{id:pass.sessionId},data:{state:'finished'}});
  expect(await guidedSettlement(pass.sessionId)).toMatchObject({outcome:'completed',unresolved:1,submitted:2,trainingPassed:1});
  await prisma.learningAttempt.update({where:{id:pass.attemptId},data:{gradingState:'queued',gradingVersion:2}});
  await pass.refresh();
  expect(await guidedSettlement(pass.sessionId)).toMatchObject({outcome:'partial',pendingGrading:1,submitted:2});
});

it('dispatches the study history tool by track and preserves work identity restrictions', async () => {
  const f=await fixture(), day='2031-06-01T05:00:00Z';
  const legacy=await f.submit(day,{mode:'knowledge'}), guided=await f.submit(day);
  const def=builtinToolDefinitions().find(t=>t.function.name==='learning_read');
  expect(def?.function.parameters).toMatchObject({properties:{track:{enum:['guided','practice','all']}}});
  const context={...contextFromRequest({pageContext:{page:'learning'}}),identityId:'study' as const};
  const input={name:'learning_read',context,toolCallId:'read',run:{id:'',leaseToken:'',conversationId:'',assistantMessageId:'',sourceUserMessageId:''},
    args:{action:'practice_history',mapId:f.map.id,track:'guided'}};
  expect(await executeBuiltinTool(input)).toMatchObject({success:true,data:{items:[{id:guided.attemptId,track:'guided'}]}});
  expect(await executeBuiltinTool({...input,args:{...input.args,track:'practice'}})).toMatchObject({success:true,data:{items:[{id:legacy.attemptId,track:'practice'}]}});
  const mixed=await executeBuiltinTool({...input,args:{...input.args,track:'all'}});
  expect(mixed).toMatchObject({success:true,data:{items:expect.arrayContaining([{id:guided.attemptId},{id:legacy.attemptId}].map(item=>expect.objectContaining(item)))}});
  expect(await executeBuiltinTool({...input,context:{...context,identityId:'work'}})).toMatchObject({success:false,code:'CAPABILITY_UNAVAILABLE'});
  for (const [action,result] of [
    ['guided_settlement',{submitted:1}],
    ['guided_reviews',{items:expect.arrayContaining([expect.objectContaining({nodeId:f.node.id})])}],
    ['guided_unit',{session:expect.objectContaining({id:guided.sessionId})}],
  ] as const) {
    const read = {...input,args:{action,sessionId:guided.sessionId,mapId:f.map.id}};
    const response=await executeBuiltinTool(read);
    expect(response,JSON.stringify(response.success?{}:response)).toMatchObject({success:true,data:result});
    expect(await executeBuiltinTool({...read,context:{...context,identityId:'work'}})).toMatchObject({success:false,code:'CAPABILITY_UNAVAILABLE'});
  }
  const job=await prisma.learningJob.create({data:{id:randomUUID(),ownerId,kind:'guided_question',mapId:f.map.id,sessionId:guided.sessionId,state:'succeeded',inputJson:'{"question":"private"}',createdAt:day,updatedAt:day}});
  await expect(readPracticeJob(job.id)).rejects.toMatchObject({code:'NOT_FOUND'});
});

it('links visible same-node study references to active or paused units, deduplicates reloads and ignores unrelated figures', async () => {
  const f=await fixture(),other=await fixture();
  const base=await f.submit('2031-01-01T06:00:00Z');
  const current=await f.submit('2031-01-02T06:00:00Z',{sourceVersionId:base.versionId});
  const unrelated=await other.submit('2031-01-01T06:00:00Z');
  const args={requestId:randomUUID(),sessionId:current.sessionId,mapId:f.map.id};
  expect((await recordGuidedReferenceExposure({...args,kind:'history',attemptId:unrelated.attemptId})).recorded).toBe(false);
  const otherPoint=await prisma.learningNode.create({data:{mapId:f.map.id,kind:'item',title:'另一个节点'}});
  await prisma.learningFigure.create({data:{id:randomUUID(),mapId:f.map.id,svg:'<svg/>',nodeIdsJson:JSON.stringify([otherPoint.id])}});
  expect((await recordGuidedReferenceExposure({...args,requestId:randomUUID(),kind:'figure',figureRevision:1})).recorded).toBe(false);
  await prisma.learningFigure.update({where:{mapId:f.map.id},data:{revision:2,nodeIdsJson:JSON.stringify([f.node.id])}});
  await prisma.learningPracticeSession.update({where:{id:current.sessionId},data:{state:'paused'}});
  const viewed={...args,requestId:randomUUID(),kind:'figure',figureRevision:2};
  expect((await recordGuidedReferenceExposure(viewed)).recorded).toBe(true);
  expect((await recordGuidedReferenceExposure({...viewed,requestId:randomUUID()})).recorded).toBe(true);
  expect(await prisma.learningGuidedEvent.count({where:{sessionId:current.sessionId,kind:'reference_exposure'}})).toBe(1);
  expect((await recordGuidedReferenceExposure({...args,requestId:randomUUID(),kind:'history',attemptId:base.attemptId})).recorded).toBe(true);
  await prisma.learningFigure.update({where:{mapId:f.map.id},data:{revision:3,nodeIdsJson:'[]'}});
  expect((await recordGuidedReferenceExposure({...args,requestId:randomUUID(),kind:'figure',figureRevision:3})).recorded).toBe(true);
  await current.refresh();
  expect(await guidedSettlement(current.sessionId)).toMatchObject({crossDayPassed:0});
});
