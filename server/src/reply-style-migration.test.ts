import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrateDatabase } from './db-migrate.js';
import { LEGACY_DEFAULT_REPLY_STYLE } from './application/reply-style-settings.js';

const migration = '20261202000000_study_reply_style';
const custom = '  保留首行空格\r\n\n第二行。\t ';
let directory: string;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dovun-style-upgrade-'));
  const original = fileURLToPath(new URL('../prisma/', import.meta.url));
  await copyFile(join(original, 'schema.prisma'), join(directory, 'schema.prisma'));
  await cp(join(original, 'migrations'), join(directory, 'migrations'), {
    recursive: true,
    filter: path => !/^\d{14}_/.test(basename(path)) || basename(path) < migration,
  });
  const legacy = join(directory, 'legacy.db');
  new DatabaseSync(legacy).close();
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve('prisma/build/index.js'), 'migrate', 'deploy', '--schema', join(directory, 'schema.prisma')], {
    env: { ...process.env, DATABASE_URL: `file:${legacy}` }, stdio: 'pipe',
  });
}, 30_000);

afterAll(async () => { if (directory) await rm(directory, { recursive: true, force: true }); });

describe('reply style database upgrade', () => {
  it.each([
    { name: 'custom', legacy: custom, study: custom },
    { name: 'empty', legacy: '', study: '' },
    { name: 'alias', legacy: LEGACY_DEFAULT_REPLY_STYLE, study: null },
    { name: 'missing', legacy: null, study: null },
  ])('preserves the effective common style in a $name legacy database', async ({ name, legacy, study }) => {
    const path = join(directory, name + '.db');
    await copyFile(join(directory, 'legacy.db'), path);
    const db = new DatabaseSync(path);
    try {
      expect(db.prepare("SELECT name FROM pragma_table_info('app_settings') WHERE name = 'study_reply_style'").get()).toBeUndefined();
      if (legacy !== null) db.prepare("INSERT INTO app_settings (id, reply_style, openai_model) VALUES ('default', ?, 'keep-model')").run(legacy);
      await migrateDatabase(`file:${path}`);
      const read = () => db.prepare("SELECT reply_style, study_reply_style, openai_model FROM app_settings WHERE id = 'default'").get();
      expect(read()).toEqual(legacy === null ? undefined : { reply_style: legacy, study_reply_style: study, openai_model: 'keep-model' });

      let expectedStudy = study;
      if (name === 'alias') {
        // Study is the only customized side on this installation.
        db.exec("UPDATE app_settings SET study_reply_style = 'study only' WHERE id = 'default'");
        await migrateDatabase(`file:${path}`);
        expectedStudy = 'study only';
        expect(read()).toEqual({ reply_style: LEGACY_DEFAULT_REPLY_STYLE, study_reply_style: expectedStudy, openai_model: 'keep-model' });
      }
      // An old binary can still insert or update only the original column.
      db.exec("INSERT INTO app_settings (id, reply_style) VALUES ('default', 'work only') ON CONFLICT(id) DO UPDATE SET reply_style = excluded.reply_style");
      if (name === 'custom') {
        db.exec("UPDATE app_settings SET study_reply_style = '' WHERE id = 'default'");
        expectedStudy = '';
      }
      const expected = { reply_style: 'work only', study_reply_style: expectedStudy, openai_model: legacy === null ? '' : 'keep-model' };
      expect(read()).toEqual(expected);
      await migrateDatabase(`file:${path}`);
      expect(read()).toEqual(expected);
      expect(db.prepare('SELECT count(*) AS n FROM _prisma_migrations WHERE migration_name = ? AND finished_at IS NOT NULL').get(migration)).toEqual({ n: 1 });
    } finally { db.close(); }
  }, 30_000);
});
