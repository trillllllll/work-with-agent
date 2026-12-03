import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { prismaClientIsCurrent } from './prisma-current.mjs';

const root = resolve(import.meta.dirname, '..');
const scratch = await realpath(await mkdtemp(join(tmpdir(), 'dovun-bdd-')));
// Start under a disposable cwd and home, so the app only sees fixture settings.
const env = {
  ...Object.fromEntries(['PATH', 'SystemRoot', 'PRISMA_SCHEMA_ENGINE_BINARY', 'PRISMA_QUERY_ENGINE_LIBRARY']
    .filter(key => process.env[key]).map(key => [key, process.env[key]])),
  NODE_ENV: 'test', HOME: scratch, USERPROFILE: scratch, DOVUN_DATA_DIR: scratch,
  AGENT_WORKSPACE_ROOT: scratch, DATABASE_URL: 'file:' + join(scratch, 'fixture.db').replaceAll('\\', '/'),
};
const options = { cwd: scratch, env };
const loader = ['--import', import.meta.resolve('tsx')];
try {
  if (!await prismaClientIsCurrent(root)) {
    execFileSync(process.execPath, [fileURLToPath(import.meta.resolve('prisma/build/index.js')), 'generate',
      '--schema', join(root, 'server/prisma/schema.prisma')], options);
  }
  execFileSync(process.execPath, [...loader, join(root, 'server/src/db-migrate.ts')], options);
  const result = spawnSync(process.execPath, [...loader, join(root, 'node_modules/@cucumber/cucumber/bin/cucumber.js'),
    '--import', join(root, 'bdd/steps/*.mjs'), join(root, 'bdd/*.feature'), ...process.argv.slice(2)],
    { ...options, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  await rm(scratch, { recursive: true, force: true });
}
