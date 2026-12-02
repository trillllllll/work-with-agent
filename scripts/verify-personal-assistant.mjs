import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { prismaClientIsCurrent } from './prisma-current.mjs';

const root = resolve(import.meta.dirname, '..');
const { values: { 'browser-only': browserOnly, 'contracts-only': contractsOnly, grep } } = parseArgs({
  options: { 'browser-only': { type: 'boolean' }, 'contracts-only': { type: 'boolean' }, grep: { type: 'string' } },
});
if (contractsOnly && browserOnly) throw new Error('Choose one verification mode');
if (grep !== undefined && (!browserOnly || !grep.trim())) throw new Error('--grep requires --browser-only and a pattern');
if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Use Node 22 or newer');
// Child processes pick up local dotenv files automatically. This verifier is
// intended for an isolated checkout and must use only the fixture settings.
for (const file of ['.env', 'server/.env', 'client/.env', 'client/.env.local', 'client/.env.development', 'client/.env.development.local', 'client/.env.production', 'client/.env.production.local']) {
  if (existsSync(resolve(root, file))) throw new Error('Use a checkout without local credentials: ' + file);
}

const scratch = mkdtempSync(resolve(tmpdir(), 'dovun-personal-check-'));
const browserDb = 'personal-check-' + randomUUID() + '.db';
const databasePath = resolve(root, 'e2e/.data', browserDb);
const env = Object.fromEntries([
  'PATH', 'TMPDIR', 'TMP', 'TEMP', 'SystemRoot', 'ComSpec', 'PLAYWRIGHT_BROWSERS_PATH',
  'E2E_API_PORT', 'E2E_UI_PORT', 'E2E_MOCK_PORT',
  'PRISMA_SCHEMA_ENGINE_BINARY', 'PRISMA_QUERY_ENGINE_LIBRARY',
].flatMap((key) => process.env[key] ? [[key, process.env[key]]] : []));
// Use the installed Playwright binaries, but give the server, browsers and
// package tools a disposable home without the operator's settings.
const fixtureHome = resolve(scratch, 'home');
mkdirSync(fixtureHome);
const cache = process.platform === 'darwin' ? resolve(homedir(), 'Library/Caches')
  : process.platform === 'win32' ? process.env.LOCALAPPDATA ?? resolve(homedir(), 'AppData/Local')
  : process.env.XDG_CACHE_HOME ?? resolve(homedir(), '.cache');
Object.assign(env, {
  HOME: fixtureHome,
  USERPROFILE: fixtureHome,
  PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH ?? resolve(cache, 'ms-playwright'),
  DATABASE_URL: 'file:' + resolve(scratch, 'fixture.db'),
  DOVUN_DATA_DIR: resolve(scratch, 'runtime'),
  KNOWLEDGE_STORAGE_ROOT: resolve(scratch, 'blobs'),
  DOVUN_RUNNER_DIR: resolve(scratch, 'runner'),
  AGENT_WORKSPACE_ROOT: scratch,
  DOVUN_BIND_HOST: '127.0.0.1',
  E2E_API_PORT: env.E2E_API_PORT ?? '32715',
  E2E_UI_PORT: env.E2E_UI_PORT ?? '32716',
  E2E_MOCK_PORT: env.E2E_MOCK_PORT ?? '32717',
  E2E_DATABASE_FILE: browserDb,
});
for (const key of ['E2E_API_PORT', 'E2E_UI_PORT', 'E2E_MOCK_PORT']) {
  if (!/^\d{4,5}$/.test(env[key]) || Number(env[key]) < 1024 || Number(env[key]) > 65535)
    throw new Error('Invalid fixture port: ' + key);
}
if (new Set([env.E2E_API_PORT, env.E2E_UI_PORT, env.E2E_MOCK_PORT]).size !== 3)
  throw new Error('Fixture ports must be distinct');

const failures = [];
function run(label, command, args) {
  console.log('\n' + label);
  const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit', shell: false });
  if (result.status === 0) return true;
  failures.push(label);
  if (result.error) console.error(result.error.message);
  return false;
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const node = process.execPath;
try {
  if (!await prismaClientIsCurrent(root) && !run('Generate Prisma client', npm, ['run', 'prisma:generate']))
    throw new Error('Could not generate the Prisma client');
  if (!browserOnly) {
    if (run('Migrate disposable database', node, ['--import', 'tsx', 'server/src/db-migrate.ts'])) {
      run('Personal contracts and assistant identity regression', npm, ['test', '-w', 'server', '--',
        'src/personal/personal.test.ts', 'src/assistant-identity-context.test.ts']);
      if (!contractsOnly) run('Work and Study server regression', npm, ['test', '-w', 'server', '--',
        'src/assistant-context.test.ts', 'src/learning-prompt-snapshot.test.ts']);
    }
    run('Client unit tests', npm, ['test', '-w', 'client']);
    run('Shared UI controls', npm, ['run', 'controls:check']);
    run('Server and client production build', npm, ['run', 'build']);
  }
  if (!contractsOnly) run('Personal and Work browser regression on desktop and mobile', node, [
    'node_modules/@playwright/test/cli.js', 'test',
    'e2e/personal-assistant.spec.ts', 'e2e/chat-conversation.spec.ts',
    '--project=chromium', '--project=mobile', '--project=webkit-chat',
    ...(grep ? ['--grep', grep] : []),
    '--output=' + resolve(scratch, 'browser-results'),
  ]);
} finally {
  for (const suffix of ['', '-wal', '-shm', '-journal', '-runtime', '-blobs', '-runner'])
    rmSync(databasePath + suffix, { recursive: true, force: true });
  if (!failures.includes('Personal and Work browser regression on desktop and mobile')) {
    rmSync(scratch, { recursive: true, force: true });
  } else {
    console.log('Fixture logs and browser traces: ' + scratch);
  }
}
if (failures.length) {
  console.error('Failed stages:', failures.join(', '));
  process.exitCode = 1;
}
