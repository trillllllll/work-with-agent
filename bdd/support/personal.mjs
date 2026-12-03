import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DOMParser } from '@xmldom/xmldom';
import { createServer } from 'vite';
import { invokeHttp } from '../../e2e/personal-runtime-transport.mjs';
import { app } from '../../server/src/app.ts';
import { personalStore as db } from '../../server/src/infrastructure/prisma.ts';
import { createPersonalIntegration, personalIntegration, personalWorkerScopes } from '../../server/src/personal/runtime/integration.ts';
import { runPersonalWork } from '../../server/src/personal/runtime/worker.ts';
import { PERSONAL_READ_V2 } from '../../server/src/personal/authorization/rules.ts';

const scratch = process.env.DOVUN_DATA_DIR;
assert.ok(process.env.NODE_ENV === 'test' && scratch && resolve(scratch) === resolve(process.cwd())
  && process.env.DATABASE_URL === 'file:' + resolve(scratch, 'fixture.db').replaceAll('\\', '/'),
  'Run this fixture with npm run test:bdd');

async function request(path, body, headers) {
  const response = await invokeHttp(app, {
    method: body === undefined ? 'GET' : 'POST', path, headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, path + ' ' + response.body);
  return JSON.parse(response.body).data;
}

export async function ownerSession() {
  const session = randomUUID();
  const hash = value => createHash('sha256').update(value).digest('hex');
  const csrf = hash('csrf:' + session);
  await db.localSession.create({ data: {
    id: session, tokenHash: hash(session), csrfHash: hash(csrf),
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  } });
  return (path, body) => request(path, body, {
    cookie: 'dovun_session=' + session, 'x-csrf-token': csrf, 'x-dovun-personal-contract': '2',
  });
}

export async function pairMac(owner, projectName, name = '合成 Mac', platform = 'darwin') {
  const { timelineId } = await owner('/api/personal');
  const { node, token } = await owner('/api/nodes', { name });
  // Only generated IDs form filesystem paths. The user-facing project alias is independent.
  const projectRoot = resolve(scratch, 'paired-fixtures', node.id);
  await db.personalProjectDirectory.create({ data: { timelineId, nodeId: node.id, path: projectRoot, name: projectName } });
  async function lease() {
    const result = await request('/api/v1/node/lease', {
      max: 1, capabilities: { protocol: 2, platform, providers: [], personalRead: PERSONAL_READ_V2, allowedRoots: [projectRoot] },
    }, { authorization: 'Node ' + token, 'x-dovun-personal-read': PERSONAL_READ_V2 });
    if (platform === 'darwin') assert.ok(result.accepts.includes(PERSONAL_READ_V2), 'Mac supports the read protocol');
    return result.jobs;
  }
  const post = (path, body) => invokeHttp(app, {
    method: 'POST', path: '/api/v1/node' + path, body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', authorization: 'Node ' + token, 'x-dovun-personal-read': PERSONAL_READ_V2 },
  });
  async function initBranch(branch) {
    await mkdir(projectRoot, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', branch, projectRoot], {
      env: { PATH: process.env.PATH, HOME: scratch, GIT_CONFIG_NOSYSTEM: '1' },
    });
  }
  return { id: node.id, name, projectName, projectRoot, timelineId, lease, post, initBranch };
}

export async function processTurn(timelineId, model) {
  const scope = (await personalWorkerScopes()).find(scope => scope.timelineId === timelineId);
  assert.ok(scope);
  const integration = model ? createPersonalIntegration(model) : personalIntegration;
  assert.equal(await runPersonalWork(integration.runtime, scope, integration.process, 5_000), true);
}

// Load the same translated React row used in the timeline, without opening a port.
export async function openTurnRenderer() {
  const vite = await createServer({
    root: resolve(import.meta.dirname, '../../client'), envDir: scratch, cacheDir: resolve(scratch, 'vite'),
    server: { middlewareMode: true, ws: false, watch: null },
  });
  try {
    const { PersonalTurnRow } = await vite.ssrLoadModule('/src/components/personal/PersonalTurnRow.tsx');
    return {
      render(row) {
        const html = renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() },
          createElement(PersonalTurnRow, { row, readOnly: false, acting: false, suggestRemember: false })));
        return new DOMParser().parseFromString(html, 'text/html').documentElement;
      },
      close: () => vite.close(),
    };
  } catch (error) {
    await vite.close();
    throw error;
  }
}

export { db };
