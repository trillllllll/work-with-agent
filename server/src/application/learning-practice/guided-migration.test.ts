import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('applies guided migrations to a synthetic pre-guided database without rewriting or endorsing its specialist evidence', () => {
  const db = new DatabaseSync(':memory:');
  const dir = fileURLToPath(new URL('../../../prisma/migrations/', import.meta.url));
  const folders = readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const firstGuided = '20261202000000_learning_guided_units';
  const migrate = (folder: string) => db.exec(readFileSync(join(dir, folder, 'migration.sql'), 'utf8'));
  try {
    folders.filter(folder => folder < firstGuided).forEach(migrate);
    const stamp = '2025-05-19T02:30:00.000Z';
    const rawQuestion = JSON.stringify({ nodeId:'n', prompt:'历史题干，包括旧条件。', options:[{id:'a',text:'原选项'}],answer:'a' });
    db.prepare('INSERT INTO learning_questions (id,mapId,nodeId,currentVersionId,createdAt) VALUES (?,?,?,?,?)').run('q','m','n','v',stamp);
    db.prepare('INSERT INTO learning_question_versions (id,questionId,nodeId,nodeTitle,contentJson,promptVersion,createdAt) VALUES (?,?,?,?,?,?,?)').run('v','q','n','原节点名',rawQuestion,'old',stamp);
    db.prepare('INSERT INTO learning_practice_sessions (id,ownerId,mapId,mapTitle,generationJobId,mode,configJson,createdAt,updatedAt) VALUES (?,?,?,?,?,?,?,?,?)').run('s','owner','m','历史主题','job','knowledge','{}',stamp,stamp);
    db.prepare('INSERT INTO learning_practice_items (id,sessionId,questionVersionId,position,selectionReason) VALUES (?,?,?,?,?)').run('i','s','v',0,'selected_knowledge');
    db.prepare('INSERT INTO learning_answer_drafts (id,itemId,activeAttemptId,attemptNo,answerJson,revision,submitted,updatedAt) VALUES (?,?,?,?,?,?,?,?)').run('d','i','a',2,'"b"',4,1,stamp);
    db.prepare('INSERT INTO learning_attempts (id,ownerId,itemId,questionVersionId,attemptNo,clientAttemptId,answerJson,submittedAt,assisted,gradingVersion,gradingState,currentGradeId) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)').run('a','owner','i','v',2,'client','"b"',stamp,1,2,'succeeded','g2');
    const grade = db.prepare('INSERT INTO learning_grades (id,attemptId,version,method,state,result,score,maxScore,explanation,strengths,mistakesJson,promptVersion,createdAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    grade.run('g1','a',1,'rule','succeeded','incorrect',0,1,'最初判分','','["原错因"]','old',stamp);
    grade.run('g2','a',2,'model','succeeded','correct',1,1,'历史复核','','[]','old',stamp);
    db.prepare('INSERT INTO learning_review_items (id,ownerId,scopeKey,mapId,nodeId,questionId,title,reasonsJson,dueAt,paused,manualSchedule,revision,streak,lastAttemptId,lastGradeId,updatedAt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run('r','owner','question:q','m','n','q','原题','["manual"]','2025-07-10',1,1,5,3,'a','g2',stamp);
    db.prepare('INSERT INTO learning_review_events (id,reviewId,eventKey,kind,beforeJson,afterJson,attemptId,gradeId,createdAt) VALUES (?,?,?,?,?,?,?,?,?)').run('e','r','old:r','manual','{}','{"paused":true}','a','g2',stamp);
    const beforeTables = ['learning_questions','learning_question_versions','learning_practice_sessions','learning_practice_items','learning_answer_drafts','learning_attempts','learning_grades','learning_review_items','learning_review_events'];
    const readOld = () => beforeTables.map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY id').all());
    const before = readOld();
    const guidedMigrations = folders.filter(folder => folder === firstGuided || folder === '20261202010000_guided_node_evidence');
    expect(guidedMigrations).toHaveLength(2);
    guidedMigrations.forEach(migrate);
    expect(readOld()).toEqual(before);
    for (const table of ['learning_guided_events','guided_node_reviews','guided_node_review_events','guided_engineering_artifacts'])
      expect(db.prepare('SELECT count(*) AS rows FROM ' + table).get()?.rows).toBe(0);
  } finally {
    db.close();
  }
});
