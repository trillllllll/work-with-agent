import express, { type Express } from 'express';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, posix, relative, resolve } from 'node:path';

/** Serves the built client from the same origin as the API. API and MCP routes are registered first and keep precedence. */
export function mountDesktopStatic(app: Express, directory: string) {
  const root = resolve(directory);
  app.use(async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();

    let path: string;
    try {
      const decoded = decodeURIComponent(req.path);
      if (decoded.split('/').includes('..')) return next();
      path = posix.normalize(decoded);
    } catch {
      return next();
    }
    if (path !== '/' && path !== '/index.html' && path !== '/offline-worker.js') return next();
    const file = path === '/offline-worker.js' ? 'offline-worker.js' : 'index.html';

    let body: Buffer;
    try {
      body = await readFile(join(root, file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return next();
      return next(error);
    }
    // Release archives normalize mtimes. Different same-size builds can have
    // identical stat-based ETags (and Last-Modified), stranding old clients.
    const digest = createHash('sha256').update(body).digest('hex');
    res.type(file)
      .set('Cache-Control', 'no-cache')
      .set('ETag', `W/"sha256-${digest}"`)
      .send(body);
  });

  app.use(express.static(root, {
    index: 'index.html',
    fallthrough: true,
    redirect: false,
    setHeaders(res, file) {
      if (/^assets\/[\w.-]+-[\w-]{8}\.(?:js|css)$/.test(relative(root, file).split('\\').join('/'))) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));
}
