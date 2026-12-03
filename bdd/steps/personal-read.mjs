import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { After, AfterAll, BeforeAll, Given, When, Then } from '@cucumber/cucumber';
import { executePersonalRead } from '../../server/src/node-agent/personal-read.ts';
import { ModelAdapter } from '../../server/src/agent.ts';
import { personalPath, readActionBody } from '../../client/src/components/personal/personal-contract.ts';
import { db, openTurnRenderer, ownerSession, pairMac, processTurn } from '../support/personal.mjs';

let renderer;
BeforeAll({ timeout: 30_000 }, async () => { renderer = await openTurnRenderer(); });
AfterAll(async () => {
  try { await renderer?.close(); } finally { await db.$disconnect(); }
});

async function startChat(project, name) {
  this.owner = await ownerSession();
  this.mac = await pairMac(this.owner, project, name);
  assert.deepEqual(await this.mac.lease(), []);
  this.personal = (route, body) => this.owner(personalPath(route, this.mac.timelineId), body);
}

Given('合成 Mac 在线并共享了项目“{}”', async function (project) { await startChat.call(this, project); });
Given('名为“{}”的合成 Mac 在线并共享了项目“{}”', async function (name, project) {
  await startChat.call(this, project, name);
});

When('我在个人助手里发送“{}”', async function (question) {
  this.question = question;
  this.sendBody = { question, requestKey: randomUUID() };
  const accepted = await this.personal('/send', this.sendBody);
  this.taskId = accepted.taskId;
  this.seq = accepted.seq;
  await processTurn(this.mac.timelineId, this.model);
});

Then('这一轮显示该 Mac、项目目录和读取当前分支的本次授权', async function () {
  this.offered = await this.personal('/turns/' + this.seq);
  assert.equal(this.offered.activity.state, 'awaiting_approval', this.offered.activity.reasonCode);
  assert.equal(this.offered.grant.status, 'offered');
  assert.deepEqual(this.offered.grant.operation, { kind: 'branch' });
  assert.ok(this.offered.grant.approvalId);
  const row = renderer.render(this.offered);
  for (const text of [this.mac.name, this.mac.projectName, this.mac.projectRoot, '本次只读授权', '读取当前 Git 分支']) {
    assert.ok(row.textContent.includes(text), '原轮授权应显示 ' + text);
  }
  const card = Array.from(row.getElementsByTagName('*')).find(el => el.getAttribute('data-approval-id') === this.offered.grant.approvalId);
  assert.ok(card, '原轮应显示本次授权卡');
  const reject = Array.from(card.getElementsByTagName('button')).find(el => el.textContent === '拒绝');
  assert.ok(reject && !reject.hasAttribute('disabled'), '本次授权可拒绝');
  assert.deepEqual(await this.mac.lease(), []);
});

When('我拒绝这一轮的授权', async function () {
  const decision = readActionBody(this.offered, { step: 'decision', approve: false });
  assert.ok(decision);
  await this.personal('/reads/' + this.seq + '/decision', decision);
  await processTurn(this.mac.timelineId, this.model);
});

Then('Mac 领不到读取任务', async function () {
  assert.deepEqual(await this.mac.lease(), []);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id, kind: 'personal_read' } }), 0);
});

Then('原对话显示“{}”，没有读取结果', async function (message) {
  const timeline = await this.personal('/');
  const original = timeline.rows.find(row => row.seq === this.seq);
  assert.ok(original);
  assert.equal(original.question, this.question);
  assert.equal(original.activity.state, 'cancelled');
  assert.equal(original.activity.reasonCode, 'GRANT_DENIED');
  const row = renderer.render(original);
  assert.equal(row.getAttribute('data-seq'), String(this.seq));
  const elements = Array.from(row.getElementsByTagName('*'));
  assert.equal(elements.find(el => el.getAttribute('data-role') === 'user')?.textContent, this.question);
  const statuses = elements.filter(el => el.getAttribute('role') === 'status').map(el => el.textContent);
  assert.deepEqual(statuses, [message]);
  assert.ok(!elements.some(el => el.getAttribute('data-testid') === 'personal-read-receipt'));
  assert.ok(!elements.some(el => el.hasAttribute('data-approval-id')));
});

Given('模型按个人助手收到的能力说明生成示例答复', function () {
  this.model = {
    async personalTurn() {
      return { contextWindow: null, decide: async () => ({ kind: 'chat' }), async *stream(messages) {
        const instructions = messages[0].content;
        if (instructions.includes('read_app_knowledge')) {
          yield { text: '<tool_call>read_app_knowledge</tool_call>' };
        } else if (instructions.includes('Git 分支') && instructions.includes('批准') && instructions.includes('记忆')) {
          yield { text: '我能结合个人记忆继续聊，也能查共享项目的当前 Git 分支。你提出读取请求并批准后，Mac 才会执行。' };
        } else {
          yield { text: '我能帮忙。' };
        }
      } };
    },
  };
  this.discovery = [];
  const discovery = this.discovery;
  db.$on('query', event => {
    if (/SELECT.*FROM .*PersonalProjectDirectory/is.test(event.query)) discovery.push(event.query);
  });
});

Then('原轮回答能查什么以及何时需要批准，未查找设备或请求读取', async function () {
  const turn = await this.personal('/originals/' + this.seq);
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.status, 'completed');
  const text = renderer.render(turn).textContent;
  for (const phrase of ['个人记忆', '共享项目', '当前 Git 分支', '批准后']) assert.ok(text.includes(phrase), text);
  assert.deepEqual(this.discovery, []);
  assert.equal(turn.grant, undefined);
  assert.equal(await db.personalDeviceRead.count({ where: { seq: this.seq } }), 0);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id, kind: 'personal_read' } }), 0);
});

// Only the provider boundary is scripted. Production code builds and validates both requests.
After(function () { if (this.restoreFetch) this.restoreFetch(); });
function provider(world, decision, reply = '我们可以聊春天的花。') {
  const original = globalThis.fetch;
  world.restoreFetch = () => { globalThis.fetch = original; };
  world.requests = [];
  world.model = new ModelAdapter({ async credentials(identity) {
    assert.equal(identity, 'personal');
    return { baseUrl: 'https://fixture.invalid/v1', model: 'fake-personal', apiKey: 'fixture' };
  } });
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), 'https://fixture.invalid/v1/chat/completions');
    const payload = JSON.parse(init.body);
    assert.equal(payload.tools, undefined);
    world.requests.push(payload);
    if (payload.stream === false && typeof decision === 'function') return decision(payload, init.signal);
    if (payload.stream === false) return new Response(JSON.stringify({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(
        payload.messages.at(-1).content.includes('换个话题') ? { kind: 'chat' } : decision) } }],
    }));
    return new Response('data: ' + JSON.stringify({ choices: [{
      index: 0, delta: { content: reply }, finish_reason: 'stop',
    }] }) + '\n\n');
  };
}

Given('模型提议读取该项目在“{}”的分支', async function (device) {
  this.other = await pairMac(this.owner, this.mac.projectName, '另一台', device === 'Mac' ? 'win32' : 'darwin');
  assert.deepEqual(await this.other.lease(), []);
  provider(this, { kind: 'read_branch', request: '帮我查一下', project: this.mac.projectName, device });
});

When('我批准授权后聊一个新话题', async function () {
  this.branch = 'fixture/' + randomUUID();
  await this.mac.initBranch(this.branch);
  await this.personal('/reads/' + this.seq + '/decision', readActionBody(this.offered, { step: 'decision', approve: true }));
  await processTurn(this.mac.timelineId, this.model);
  const later = await this.personal('/send', { requestKey: randomUUID(), question: '换个话题，春天有什么花？' });
  this.later = later.seq;
  await processTurn(this.mac.timelineId, this.model);
  assert.equal((await this.personal('/turns/' + this.seq)).activity.state, 'waiting_receipt');
  assert.equal((await this.personal('/turns/' + this.seq)).readResult, undefined);
  assert.equal((await this.personal('/send', this.sendBody)).taskId, this.taskId);
});

When('配对的 Mac 在本轮许可下返回分支', async function () {
  const [job, ...others] = await this.mac.lease();
  assert.deepEqual(others, []);
  assert.equal(job.payload.approvalId, this.offered.grant.approvalId);
  assert.equal(job.payload.grantRevision, this.offered.grant.grantRevision);
  const path = '/jobs/' + job.id;
  const binding = { dispatchKey: job.payload.dispatchKey, grantRevision: job.payload.grantRevision };
  const begin = await this.mac.post(path + '/personal-read/begin', { ...binding, leaseToken: job.leaseToken });
  assert.equal(begin.status, 200);
  const admission = JSON.parse(begin.body).data;
  assert.equal(admission.root, this.mac.projectRoot);
  assert.deepEqual(admission.selection, { kind: 'branch' });
  const value = await executePersonalRead(admission.root, admission.selection, [this.mac.projectRoot]);
  assert.equal(value, this.branch);
  const report = { ok: true, leaseToken: job.leaseToken, result: { ...binding, version: 2,
    admissionId: admission.admissionId, outcome: { kind: 'ok', value } } };
  assert.equal((await this.other.post(path + '/result', report)).status, 404);
  assert.equal((await this.mac.post(path + '/result', { ...report, leaseToken: 'stale' })).status, 409);
  assert.equal((await this.mac.post(path + '/result', { ...report, result: { ...report.result, dispatchKey: 'wrong' } })).status, 409);
  assert.equal((await this.personal('/turns/' + this.seq)).readResult, undefined);
  for (let i = 0; i < 2; i++) {
    const receipt = await this.mac.post(path + '/result', report);
    assert.equal(receipt.status, 200, receipt.body);
    assert.deepEqual(JSON.parse(receipt.body).data, { state: 'succeeded', receiptId: job.id });
  }
  assert.equal((await this.mac.post(path + '/result', { ...report, result: { ...report.result,
    outcome: { kind: 'ok', value: 'wrong/branch' } } })).status, 409);
  const count = this.requests.length;
  await processTurn(this.mac.timelineId, this.model);
  assert.equal(this.requests.length, count, 'receipt settles from authorized device data');
  assert.equal(await db.personalInbox.count({ where: { taskId: this.taskId, kind: 'device.receipt' } }), 1);
  assert.equal(await db.nodeJob.count({ where: { dispatchKey: job.payload.dispatchKey } }), 1);
});

Then('刷新后只有原轮显示这次回执和分支来源', async function () {
  const { rows } = await this.personal('/');
  const original = rows.find(r => r.seq === this.seq);
  assert.equal(original.question, this.question);
  assert.equal(original.taskId, this.taskId);
  assert.equal(original.answer, this.branch);
  assert.equal(original.readResult, this.branch);
  assert.equal(original.activity.state, 'completed');
  assert.ok(renderer.render(original).textContent.includes(this.branch));
  assert.deepEqual(original.sources.map(({ kind, id }) => ({ kind, id })), [{ kind: 'personal_read', id: String(this.seq) }]);
  assert.equal((await this.personal('/sources/personal_read/' + this.seq)).content, this.branch);
  assert.equal(rows.find(r => r.seq === this.later).answer, '我们可以聊春天的花。');
  assert.ok(rows.every(r => r.seq === this.seq || !JSON.stringify(r).includes(this.branch)));
});

Given('独立意图判断返回“{}”', function (failure) {
  provider(this, async (_request, signal) => {
    if (failure === '截断') return new Response('{"choices":[{"message":{"role":"assistant","content":"');
    if (failure === '超时') return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
      content: JSON.stringify({ kind: 'execute', project: this.mac.projectName, command: 'git status' }) } }] });
  }, '这次没有取得回退样本的分支读取结果。');
});

Then('普通回复保留当前请求并说明没有读取结果', async function () {
  assert.deepEqual(this.requests.map(r => [r.stream, r.model, r.messages.at(-1).content]), [
    [false, 'fake-personal', this.question], [true, 'fake-personal', this.question],
  ]);
  const turn = await this.personal('/turns/' + this.seq);
  assert.equal(turn.status, 'completed');
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.answer, '这次没有取得回退样本的分支读取结果。');
  assert.equal(turn.grant, undefined);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id } }), 0);
  assert.deepEqual(await this.mac.lease(), []);
});

Given('模型回答带有协议示例和图片的说明', function () {
  this.literal = '示例中的代码是 `<tool_call>read()</tool_call>`。![插图](https://fixture.invalid/pic) 后文仍是说明。';
  provider(this, { kind: 'chat' }, this.literal);
});

Then('原轮保留完整说明，展示文字且未加载远程图片', async function () {
  const original = await this.personal('/originals/' + this.seq);
  assert.equal(original.answer, this.literal);
  assert.equal(original.kind, 'chat');
  assert.equal(original.grant, undefined);
  const row = renderer.render(original);
  assert.ok(row.textContent.includes('<tool_call>read()</tool_call>'));
  assert.ok(row.textContent.includes('后文仍是说明'));
  assert.equal(row.getElementsByTagName('img').length, 0);
  assert.equal(row.getElementsByTagName('tool_call').length, 0);
  assert.equal(await db.nodeJob.count({ where: { nodeId: this.mac.id } }), 0);
});

Then('原轮提示找不到匹配位置，两台在线电脑都没有本次授权', async function () {
  const turn = await this.personal('/originals/' + this.seq);
  assert.equal(turn.taskId, this.taskId);
  assert.equal(turn.activity.reasonCode, 'NO_ELIGIBLE_LOCATION');
  assert.equal(turn.activity.state, 'failed');
  assert.equal(turn.grant, undefined);
  assert.deepEqual(await this.mac.lease(), []);
  assert.deepEqual(await this.other.lease(), []);
  assert.equal(await db.personalDeviceRead.count({ where: { runtimeTaskId: this.taskId } }), 0);
});

Given('上一轮只是讨论查分支的说法和这台 Mac 的项目名', async function () {
  const previous = '我们说的项目叫' + this.mac.projectName + '，在' + this.mac.name + '上。刚才只是在举“帮我查一下”的例子。';
  const ref = { kind: 'read_branch', request: '帮我查一下', project: this.mac.projectName, device: this.mac.name };
  provider(this, async payload => {
    const current = payload.messages.at(-1).content;
    if (current !== previous) {
      const { recent } = JSON.parse(payload.messages[1].content);
      assert.ok(recent.includes(previous));
    }
    return Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant',
      content: JSON.stringify(current === previous ? { kind: 'chat' } : ref) } }] });
  }, '刚才讨论的项目是' + this.mac.projectName + '。');
  const initial = await this.personal('/send', { question: previous, requestKey: randomUUID() });
  await processTurn(this.mac.timelineId, this.model);
  assert.equal((await this.personal('/turns/' + initial.seq)).kind, 'chat');
});

Then('本轮只回答项目名，没有申请授权', async function () {
  const turn = await this.personal('/turns/' + this.seq);
  assert.equal(turn.kind, 'chat');
  assert.equal(turn.answer, '刚才讨论的项目是' + this.mac.projectName + '。');
  assert.equal(turn.grant, undefined);
  assert.equal(await db.personalDeviceRead.count({ where: { runtimeTaskId: this.taskId } }), 0);
  assert.deepEqual(await this.mac.lease(), []);
});

Given('同项目另一台设备是 Windows，模型漏掉了我指定的电脑', async function () {
  this.other = await pairMac(this.owner, this.mac.projectName, '书桌小白', 'win32');
  await this.other.lease();
  provider(this, { kind: 'read_branch', request: '帮我查一下', project: this.mac.projectName, device: null });
});
