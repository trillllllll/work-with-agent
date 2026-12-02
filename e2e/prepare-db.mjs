import { mkdir, rm } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { prismaClientIsCurrent } from '../scripts/prisma-current.mjs';

const root = process.cwd();
const databaseFile = process.env.E2E_DATABASE_FILE ?? 'agent-studio-e2e.db';
if (basename(databaseFile) !== databaseFile || !databaseFile.endsWith('.db')) {
  throw new Error('E2E_DATABASE_FILE must be a .db filename under e2e/.data');
}
const databasePath = resolve(root, 'e2e/.data', databaseFile);
await mkdir(dirname(databasePath), { recursive: true });
await Promise.all(['', '-journal', '-wal', '-shm'].map(suffix => rm(databasePath + suffix, { force: true })));
const command = process.platform === 'win32' ? 'cmd.exe' : 'npm';
const runScript = (script) => {
  const args = process.platform === 'win32' ? ['/d', '/s', '/c', `npm run ${script}`] : ['run', script];
  execFileSync(command, args, { cwd: root, env: { ...process.env, DATABASE_URL: `file:${databasePath}` }, stdio: 'inherit' });
};

if (!await prismaClientIsCurrent(root)) runScript('prisma:generate');
execFileSync(process.execPath, ['--import', 'tsx', 'server/src/db-migrate.ts'], {
  cwd: root, env: { ...process.env, DATABASE_URL: `file:${databasePath}` }, stdio: 'inherit',
});
