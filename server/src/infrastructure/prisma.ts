import dotenv from 'dotenv';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';

dotenv.config({ path: resolve(process.cwd(), 'server/.env') });
dotenv.config();

export function sqliteConnectionUrl(url: string) {
  if (!url.startsWith('file:')) return url;
  const separator = url.indexOf('?');
  const path = separator < 0 ? url : url.slice(0, separator);
  const params = new URLSearchParams(separator < 0 ? '' : url.slice(separator + 1));
  // SQLite has one writer. Multiple native connections can exhaust the engine
  // workers waiting for its write lock, including the transaction holding it.
  params.set('connection_limit', '1');
  return `${path}?${params}`;
}

const datasourceUrl = process.env.DATABASE_URL;
export const personalStore = new PrismaClient({ datasourceUrl: datasourceUrl ? sqliteConnectionUrl(datasourceUrl) : undefined, log: process.env.NODE_ENV === 'test' ? [{level:'query', emit:'event'}] : [] });

// Legacy knowledge readers and writers must never resolve personal records by ID,
// including historical versions. Only the scoped personal repository uses the base client.
export const prisma = personalStore.$extends({
  query: {
    $allModels: {
      async $allOperations({ model, operation, args, query }) {
        const personalModel = model === 'Memory' || model === 'MemoryVersion';
        if (personalModel && !operation.startsWith('create')) {
          const scoped = args as { where?: Record<string, unknown> };
          const legacy = { identityId: { not: 'personal' } };
          const where = scoped.where ?? {};
          scoped.where = { ...where, AND: [where.AND ?? {}, model === 'Memory' ? legacy : { memory: legacy }].flat() };
        }
        return query(args);
      },
    },
  },
}) as unknown as PrismaClient;
