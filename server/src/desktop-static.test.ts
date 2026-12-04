import express from 'express';
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import supertest from 'supertest';
import { expect, it } from 'vitest';
import { mountDesktopStatic } from './desktop-static.js';

it('revalidates same-size releases with normalized mtimes without losing long-lived asset caching', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dovun-shell-test-'));
  const update = async (filename: string, body: string) => {
    const path = join(directory, filename);
    await writeFile(path, body);
    await utimes(path, 0, 0);
  };
  try {
    await mkdir(join(directory, 'assets'));
    await update('assets/index-BsSh9Aph.js', 'console.log("new");');
    await update('assets/app.js', 'console.log("mutable");');
    const host = express();
    mountDesktopStatic(host, directory);
    const http = supertest(host);
    const epoch = new Date(0).toUTCString();

    for (const [file, paths, oldBody, newBody] of [
      ['index.html', ['/', '/index.html', '/index%2ehtml', '/?from=mobile'], '<title>old</title>', '<title>new</title>'],
      ['offline-worker.js', ['/offline-worker.js'], '/* worker old */', '/* worker new */'],
    ] as const) {
      await update(file, oldBody);
      const old = await http.get(paths[0]).expect(200);
      const legacyTag = `W/"${Buffer.byteLength(oldBody).toString(16)}-0"`;
      await update(file, newBody);

      for (const path of paths) {
        for (const headers of [
          { 'If-None-Match': legacyTag, 'If-Modified-Since': epoch },
          { 'If-None-Match': legacyTag },
          { 'If-Modified-Since': epoch },
          { 'If-None-Match': old.headers.etag as string },
        ]) {
          const response = await http.get(path).set(headers as Record<string, string>).expect(200);
          expect(response.text).toBe(newBody);
          expect(response.headers['cache-control']).toBe('no-cache');
          expect(response.headers['last-modified']).toBeUndefined();
          expect(response.headers.etag).not.toBe(old.headers.etag);
          await http.get(path).set('If-None-Match', response.headers.etag).expect(304);
          await http.head(path).expect('ETag', response.headers.etag).expect(200);
        }
      }
    }

    const hashed = await http.get('/assets/index-BsSh9Aph.js').expect(200);
    expect(hashed.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const plain = await http.get('/assets/app.js').expect(200);
    expect(plain.headers['cache-control']).not.toContain('immutable');
    await http.get('/api/missing').expect(404);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
