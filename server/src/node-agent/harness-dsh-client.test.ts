import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { resolveDshCli } from './harness-dsh-client.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return { ...original, access: vi.fn(original.access) };
});

afterEach(() => {
  vi.mocked(access).mockReset();
  vi.unstubAllEnvs();
});

it('finds the bundled DSH launcher without relying on the shell PATH', async () => {
  vi.stubEnv('DOVUN_DSH_BIN', undefined);
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const launcher = resolve('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh');
  vi.mocked(access).mockImplementation(async (path) => {
    if (path !== launcher) throw new Error('Launcher not found');
  });
  try {
    expect(await resolveDshCli()).toEqual({ command: launcher, prefix: [] });
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform });
  }
});
