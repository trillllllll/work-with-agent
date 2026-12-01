// Deterministic model transport fixture, not a substitute for real-model teaching evaluation.
import http from 'node:http';

const port = Number(process.env.LEARNING_E2E_MODEL_PORT ?? 4038);
const json = (response, status, body) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)); };
const completion = (response, text, stream) => {
  if (!stream) return json(response, 200, { choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 60 }, model: 'learning-workflow-fixture' })}\n\n`);
  response.end('data: [DONE]\n\n');
};
const toolCompletion = (response, args, stream) => {
  const call = { id: 'learning-card-fixture', type: 'function', function: { name: 'show_learning_card', arguments: JSON.stringify(args) } };
  if (!stream) return json(response, 200, { choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] });
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...call }] }, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
  response.end('data: [DONE]\n\n');
};

const generation = input => {
  const { config, nodes } = input;
  if (!config || !Array.isArray(nodes) || !nodes.length || !Number.isInteger(config.count)) throw new Error('Invalid generation input fixture contract');
  const types = config.types?.length ? config.types : ['single'];
  return {
    title: '学习练习验收题集',
    questions: Array.from({ length: config.count }, (_, index) => {
      const node = nodes[index % nodes.length], type = types[index % types.length];
      const options = type === 'short' ? [] : type === 'boolean'
        ? [{ id: 'true', text: '正确' }, { id: 'false', text: '错误' }]
        : [{ id: 'a', text: '提交时保存原始答案' }, { id: 'b', text: '重做时覆盖历史答案' }, { id: 'c', text: type === 'multiple' ? '保留每次作答记录' : '只保存最后一次得分' }];
      return {
        nodeId: node.id, type,
        prompt: `练习验收第 ${index + 1} 题：${type === 'short' ? '请说明为什么应保留每次作答记录。' : type === 'boolean' ? '题目修改后，原作答仍应关联当时题目版本。' : type === 'multiple' ? '哪些行为可以保留可核查的学习记录？' : '提交答案时，哪种行为能够保留可核查的学习记录？'}`,
        options, answer: type === 'short' ? '保留原始答案和题目版本，才能回看每次学习过程。' : type === 'boolean' ? 'true' : type === 'multiple' ? ['a', 'c'] : 'a',
        explanation: '验收解析：原始答案和对应题目版本应保留，后续重做产生新的作答记录。',
        rubric: '提到保留原始答案、题目版本或历史可核查性即可；简答满分 1。',
        hints: ['想想重做后是否还需要回看旧答案。'], difficulty: config.difficulty,
        objective: '理解学习记录持久化', source: { kind: 'note', label: node.title, nodeRevision: node.revision },
      };
    }),
  };
};

// Shape and content are deterministic so failures can be attributed to the application.
const guidedQuestion = input => {
  const indexTopic = input.node.title.includes('叶页');
  const variant = Boolean(input.sourceQuestion);
  const type = ['coach','rebuild'].includes(input.unit.format) ? 'short' : input.unit.format;
  const answerText = indexTopic ? '沿叶页的兄弟链访问到区间上界' : '以订阅已持久确认的位置判断';
  const prompt = indexTopic
    ? variant ? '从非首叶页读到区间起点，中途分裂了叶页，接下来按什么关系找下一页？' : '定位区间左端后，接下来怎样读到右端？'
    : variant ? '消费者交接时，一条消息只收到了但尚未确认。重连从何处恢复？' : '订阅在确认后断开连接，恢复时应依据什么位置？';
  const options = type === 'short' ? [] : type === 'boolean' ? [{id:'yes',text:'正确'},{id:'no',text:'错误'}]
    : [{id:'a',text:answerText},{id:'b',text:indexTopic?'逐个扫描所有内节点':'只看已经投递的位置'},{id:'c',text:indexTopic?'发现超过上界时停止':'区分接收与确认'}];
  return {question:{nodeId:input.node.id,type,prompt:type==='boolean'?prompt+' 判断陈述：'+answerText+'。':prompt,
    options, answer:type==='short'?answerText:type==='boolean'?'yes':type==='multiple'?['a','c']:'a',
    explanation:answerText+'。',rubric:'应说明对应状态及观察依据。',hints:['回想记录的含义。'],difficulty:'medium',objective:input.node.title,
    source:{kind:'model_example',label:'合成场景'},...(variant?{variantOfQuestionVersionId:input.sourceQuestion.versionId}:{})},
    variation:variant?{condition:'加入一次交接或结构变化的边界',reasoning:'需要先核对变化前保存的状态'}:null,
    visual:{svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 30"><rect x="5" y="5" width="25" height="15"/></svg>',
      conditions:indexTopic?'矩形表示已定位的叶页。':'矩形表示已经接收的消息。'}};
};

const server = http.createServer(async (request, response) => {
  if (request.url === '/health') return json(response, 200, { fixture: 'learning-workflow', ok: true });
  if (request.method !== 'POST' || request.url !== '/v1/chat/completions') return json(response, 404, { error: 'not found' });
  try {
    let raw = ''; for await (const chunk of request) { raw += chunk; if (raw.length > 1_000_000) throw new Error('Fixture input too large'); }
    const body = JSON.parse(raw || '{}');
    const system = body.messages?.filter(message => message.role === 'system').map(message => message.content ?? '').join('\n') ?? '';
    const user = [...(body.messages ?? [])].reverse().find(message => message.role === 'user')?.content ?? '';
    if (system.includes('DOVUN_GUIDED_')) {
      const input=JSON.parse(user);
      const reply=system.includes('LESSON_V1') ? {lesson:input.node.title.includes('叶页')?'范围查找先定位左端，再沿叶页观察相邻记录。':'消息投递表示已收到，订阅确认才保存消费进度。'}
        : system.includes('DIAGNOSIS_V1') ? {kind:'misconception',detail:'混淆接收或访问与已经保存的位置。'}
        : system.includes('VARIATION_REVIEW_V1') ? {substantive:true,changedCondition:'系统状态在交接或分裂后发生变化',changedReasoning:'须比较变更前持久状态与变更后观察'}
        : guidedQuestion(input);
      return completion(response,JSON.stringify(reply),body.stream);
    }
    if (system.includes('DOVUN_PRACTICE_GENERATE_V1')) return completion(response, JSON.stringify(generation(JSON.parse(user))), body.stream);
    if (system.includes('DOVUN_PRACTICE_GRADE_V1')) {
      const input = JSON.parse(user), answer = String(input.answer ?? '');
      if (answer.includes('fixture-model-failure')) return json(response, 503, { error: 'Controlled grading fixture failure' });
      const disputed = answer.includes('有争议'), correct = /原始答案|题目版本|可核查|历史|持久确认|叶页的兄弟链/.test(answer);
      return completion(response, JSON.stringify({ result: disputed ? 'unresolved' : correct ? 'correct' : 'incorrect', score: disputed ? null : correct ? 1 : 0, maxScore: 1, explanation: disputed ? '验收样例需人工复核。' : '按题目保存的评分依据检查是否说明记录可核查性。', strengths: correct ? '指出了历史证据的作用。' : '', mistakes: correct ? [] : ['未说明为什么保留原始记录'], needsReview: disputed }), body.stream);
    }
    const marker = /学习卡片验收 (nodeId|jobId|sessionId)=([a-zA-Z0-9_-]+)/.exec(user);
    if (marker) {
      const lastUser = body.messages.findLastIndex(message => message.role === 'user');
      const alreadyShown = body.messages.slice(lastUser + 1).some(message => message.role === 'tool' && String(message.content).includes('show_learning_card'));
      if (!alreadyShown) return toolCompletion(response, { kind: marker[1] === 'nodeId' ? 'node' : 'practice', [marker[1]]: marker[2] }, body.stream);
    }
    return completion(response, '可以先回看当前题目的考点，再比较你的思路；这是一条学习辅导验收回复。', body.stream);
  } catch (error) { return json(response, 400, { error: error instanceof Error ? error.message : 'Invalid fixture request' }); }
});
server.listen(port, '127.0.0.1');
process.on('SIGTERM', () => { server.closeAllConnections(); server.close(); });
