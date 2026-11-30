// Builds a small synthetic Dovun SQLite file (subset of the real schema: the tables/columns the exporter and the
// baseline read, with Prisma's table and column names). All content is invented. Used only by tests.
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT NOT NULL);
CREATE TABLE "Memory" (
  id TEXT PRIMARY KEY, identity_id TEXT NOT NULL DEFAULT 'work', topicId TEXT, kind TEXT NOT NULL, title TEXT NOT NULL,
  content TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', health TEXT NOT NULL DEFAULT 'current',
  importance INTEGER NOT NULL DEFAULT 3, labels TEXT NOT NULL DEFAULT '[]', origin TEXT NOT NULL DEFAULT 'manual',
  revision INTEGER NOT NULL DEFAULT 1, evidence TEXT NOT NULL DEFAULT '[]', createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL);
CREATE TABLE "MemoryVersion" (
  id TEXT PRIMARY KEY, memoryId TEXT NOT NULL, revision INTEGER NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
  kind TEXT NOT NULL, status TEXT NOT NULL, health TEXT NOT NULL DEFAULT 'current', evidence TEXT NOT NULL DEFAULT '[]',
  importance INTEGER NOT NULL DEFAULT 3, labels TEXT NOT NULL DEFAULT '[]', origin TEXT NOT NULL DEFAULT 'manual',
  reason TEXT NOT NULL DEFAULT '', createdAt TEXT NOT NULL, UNIQUE (memoryId, revision));
CREATE TABLE conversations (id TEXT PRIMARY KEY, identity_id TEXT NOT NULL DEFAULT 'work', created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '');
CREATE TABLE messages (
  id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed', tool_calls TEXT, tool_call_id TEXT, created_at TEXT NOT NULL DEFAULT '');
CREATE TABLE agent_runs (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, source_user_message_id TEXT NOT NULL UNIQUE, context_json TEXT NOT NULL, created_at TEXT NOT NULL);
`;

const ctx = (scope, extra = {}) => JSON.stringify({ schemaVersion: 2, page: 'inbox', scope, taskId: null, materialId: null, selectedTaskIds: [], taskFilter: null, timeZone: 'Asia/Shanghai', referencedApprovalId: null, ...extra });
const INBOX = { kind: 'inbox' };
const TOPIC_A = { kind: 'topic', topicId: 'syn-topic-a' };

/** Question messages the tests refer to, by short name. */
export const Q = {
  cat: 'syn-m01',
  backupOld: 'syn-m03',
  backupNew: 'syn-m06',
  trivial: 'syn-m07',
  office: 'syn-m11',
  allScope: 'syn-m13',
  cleared: 'syn-m14',
};

export function buildSyntheticDovun(file) {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  db.exec("INSERT INTO topics VALUES ('syn-topic-a','合成-部署'),('syn-topic-b','合成-其它'),('syn-topic-c','合成-敏感'),('syn-topic-d','合成-缺历史')");

  const insMem = db.prepare('INSERT INTO "Memory" (id, identity_id, topicId, kind, title, content, status, importance, labels, revision, createdAt, updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
  const insVer = db.prepare('INSERT INTO "MemoryVersion" (id, memoryId, revision, title, content, kind, status, importance, labels, createdAt) VALUES (?,?,?,?,?,?,?,?,?,?)');
  const mem = (id, { identity = 'work', topic = null, kind = 'fact', importance = 3, labels = [], versions }) => {
    versions.forEach((v, i) => insVer.run(`${id}-v${i + 1}`, id, i + 1, v.title, v.content, kind, v.status ?? 'active', importance, JSON.stringify(labels), v.at));
    const last = versions[versions.length - 1];
    insMem.run(id, identity, topic, kind, last.title, last.content, last.status ?? 'active', importance, JSON.stringify(labels), versions.length, versions[0].at, last.at);
  };
  const T0 = '2026-10-01T08:00:00.000Z';
  mem('mem-cat', { labels: ['宠物'], versions: [{ at: T0, title: '宠物猫名字', content: '我家猫叫团子。' }] });
  mem('mem-rule', { kind: 'constraint', versions: [{ at: T0, title: '回复风格约束', content: '回答先给结论。' }] });
  mem('mem-backup', {
    topic: 'syn-topic-a',
    versions: [
      { at: T0, title: '数据库备份时间', content: '每天凌晨两点做全量备份。' },
      { at: '2026-10-20T08:00:00.000Z', title: '数据库备份时间', content: '每天凌晨三点做全量备份。' },
    ],
  });
  mem('mem-retired', { versions: [{ at: T0, title: '旧的打印机位置', content: '打印机在三楼。' }, { at: '2026-10-05T08:00:00.000Z', title: '旧的打印机位置', content: '打印机在三楼。', status: 'retired' }] });
  mem('mem-late', { versions: [{ at: '2026-11-10T08:00:00.000Z', title: '新办公室地址', content: '新办公室在合成大厦十二层。' }] });
  mem('mem-study', { identity: 'study', versions: [{ at: T0, title: '学习助手的猫', content: '学习身份里的猫叫团子。' }] });
  mem('mem-other-topic', { topic: 'syn-topic-b', versions: [{ at: T0, title: '别的清单备份', content: '别的清单也有数据库备份。' }] });
  mem('mem-secret', { topic: 'syn-topic-c', versions: [{ at: T0, title: '测试令牌', content: 'api_key: sk-synthetic0000000000000000' }] });
  // Filler so the inbox pool does not fit RECALL_BUDGET and the ranker actually runs.
  for (let i = 1; i <= 6; i++) mem(`mem-filler-${i}`, { importance: 2, versions: [{ at: T0, title: `杂项记录${i}`, content: `杂项正文${'长'.repeat(300)}` }] });
  // A memory with no history rows that changed after the topic-d question: its asOf state is unknown.
  insMem.run('mem-nohist', 'work', 'syn-topic-d', 'fact', '缺历史的记忆', '正文在之后改过。', 'active', 3, '[]', 3, T0, '2026-10-25T08:00:00.000Z');

  const insConv = db.prepare('INSERT INTO conversations (id, identity_id, created_at, updated_at) VALUES (?,?,?,?)');
  const insMsg = db.prepare('INSERT INTO messages (id, conversation_id, role, content, status, tool_calls, created_at) VALUES (?,?,?,?,?,?,?)');
  const insRun = db.prepare('INSERT INTO agent_runs (id, conversation_id, source_user_message_id, context_json, created_at) VALUES (?,?,?,?,?)');
  const msg = (conv, id, role, content, at, { context, toolCalls = null, status = 'completed' } = {}) => {
    insMsg.run(id, conv, role, content, status, toolCalls, at);
    if (context) insRun.run(`run-${id}`, conv, id, context, at);
  };

  insConv.run('syn-conv-1', 'work', T0, T0);
  msg('syn-conv-1', 'syn-m01', 'user', '我家猫叫什么名字？', '2026-10-10T09:00:00.000Z', { context: ctx(INBOX) });
  msg('syn-conv-1', 'syn-m02', 'assistant', '你家猫叫团子。', '2026-10-10T09:00:05.000Z');
  msg('syn-conv-1', 'syn-m03', 'user', '数据库备份几点开始？', '2026-10-12T09:00:00.000Z', { context: ctx(TOPIC_A) });
  msg('syn-conv-1', 'syn-m04', 'assistant', '', '2026-10-12T09:00:02.000Z', { toolCalls: '[{"name":"memory_read"}]' });
  msg('syn-conv-1', 'syn-m05', 'tool', '{"matches":[]}', '2026-10-12T09:00:03.000Z');
  msg('syn-conv-1', 'syn-m06', 'user', '数据库备份现在几点？', '2026-10-25T09:00:00.000Z', { context: ctx(TOPIC_A) });
  msg('syn-conv-1', 'syn-m07', 'user', '好的', '2026-10-26T09:00:00.000Z', { context: ctx(INBOX) });
  msg('syn-conv-1', 'syn-m08', 'user', '我的密码: hunter2xyz 帮我记一下', '2026-10-27T09:00:00.000Z', { context: ctx(INBOX) });
  msg('syn-conv-1', 'syn-m09', 'user', '看看这个附件里的表格', '2026-10-27T10:00:00.000Z', { context: ctx(INBOX, { schemaVersion: 3, attachments: [{ id: 'att-1' }] }) });
  msg('syn-conv-1', 'syn-m10', 'user', '<system-reminder>internal</system-reminder>', '2026-10-27T11:00:00.000Z', { context: ctx(INBOX) });
  msg('syn-conv-1', 'syn-m11', 'user', '新办公室在哪里？', '2026-10-28T09:00:00.000Z', { context: ctx(INBOX) });
  msg('syn-conv-1', 'syn-m12', 'assistant', '新办公室在合成大厦十二层。', '2026-10-28T09:00:05.000Z');
  msg('syn-conv-1', 'syn-m13', 'user', '团子是谁？', '2026-10-29T09:00:00.000Z', { context: ctx({ kind: 'all' }) });
  msg('syn-conv-1', 'syn-m14', 'user', '备份策略是怎样的？', '2026-10-30T09:00:00.000Z', { context: ctx(TOPIC_A, { schemaVersion: 3, mode: 'cleared' }) });
  msg('syn-conv-1', 'syn-m15', 'user', '没有运行记录的问题', '2026-10-30T10:00:00.000Z');

  insConv.run('syn-conv-2', 'study', T0, T0);
  msg('syn-conv-2', 'syn-s01', 'user', '学习助手里的猫叫什么？', '2026-10-10T09:00:00.000Z', { context: ctx(INBOX) });

  insConv.run('syn-conv-3', 'work', T0, T0);
  msg('syn-conv-3', 'syn-c01', 'user', '测试令牌是什么？', '2026-10-15T09:00:00.000Z', { context: ctx({ kind: 'topic', topicId: 'syn-topic-c' }) });
  msg('syn-conv-3', 'syn-d01', 'user', '缺历史的记忆写了什么？', '2026-10-15T10:00:00.000Z', { context: ctx({ kind: 'topic', topicId: 'syn-topic-d' }) });
  db.close();
}
