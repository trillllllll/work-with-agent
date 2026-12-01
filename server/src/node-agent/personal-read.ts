import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, parse } from 'node:path';
import { z } from 'zod';
import { assertAllowed, inside } from './git.js';

export const PERSONAL_READ = 'personal_project_read_v1';
export const selectionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('branch') }).strict(),
  z
    .object({
      kind: z.literal('text'),
      path: z.string().min(1).max(512),
      offset: z.number().int().min(0).max(262144),
      length: z.number().int().min(1).max(4096),
    })
    .strict(),
]);
export const personalTaskSchema = z
  .object({ id: z.string(), root: z.string(), selection: selectionSchema })
  .strict();
export type Selection = z.infer<typeof selectionSchema>;
export async function executePersonalRead(root: string, selection: Selection, roots: string[]) {
  const remote = (path: string) => /^[\\/]{2}/.test(path);
  const sensitiveDirectory =
    /^(?:\.ssh|\.aws|\.gnupg|\.kube|\.azure|\.config|\.git|credentials?|secrets?|keychains?)$/i;
  if (!isAbsolute(root) || remote(root) || root.split(/[\\/]/).some((part) => sensitiveDirectory.test(part)))
    throw new Error('项目目录已变更');
  const canonical = await Promise.all(
    roots.filter((r) => isAbsolute(r) && !remote(r)).map((r) => realpath(r).catch(() => null)),
  );
  const allowed = canonical.filter((r): r is string => r !== null && !remote(r));
  if (!allowed.some((r) => inside(r, root))) throw new Error('项目目录已变更');
  const project = await assertAllowed(root, allowed);
  if (root !== project || !(await stat(project)).isDirectory()) throw new Error('项目目录已变更');
  if (selection.kind === 'branch') {
    const dotGit = join(project, '.git');
    if (!(await lstat(dotGit)).isDirectory() || (await realpath(dotGit)) !== dotGit)
      throw new Error('请选择有本地 Git 目录的项目');
    // Read only Git's local HEAD. Running a repository command here could also
    // parse include.path entries in project-controlled Git configuration.
    const head = join(dotGit, 'HEAD');
    const file = await open(head, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 1024 || (await realpath(head)) !== head)
        throw new Error('当前分支不可读');
      const bytes = Buffer.alloc(1024);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      const ref = bytes.subarray(0, bytesRead).toString('utf8').trim();
      if (/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref)) return 'HEAD (detached)';
      if (!ref.startsWith('ref: refs/heads/')) throw new Error('当前分支不可读');
      const fullname = ref.slice(5);
      await promisify(execFile)('git', ['check-ref-format', fullname], {
        cwd: parse(project).root,
        timeout: 4000,
        maxBuffer: 4096,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
          GIT_TERMINAL_PROMPT: '0',
        },
      });
      return fullname.slice('refs/heads/'.length);
    } finally {
      await file.close();
    }
  }
  const parts = selection.path.split(/[\\/]/);
  if (
    isAbsolute(selection.path) ||
    parts.some(
      (part) =>
        !part ||
        part.includes(':') ||
        part.includes('\0') ||
        part.startsWith('.') ||
        /credential|secret|private|password|token|密钥|私密/i.test(part),
    ) ||
    !['.md', '.txt'].includes(extname(selection.path).toLowerCase())
  )
    throw new Error('请选择项目内的非私密文本文件');
  const lexical = join(project, ...parts);
  let child = project;
  for (const part of parts) {
    child = join(child, part);
    if ((await lstat(child)).isSymbolicLink()) throw new Error('文件路径包含链接');
  }
  const target = await assertAllowed(lexical, [project]);
  if (target !== lexical) throw new Error('文件路径包含链接');
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    const checked = await stat(await assertAllowed(lexical, [project]));
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.ino !== checked.ino ||
      info.dev !== checked.dev ||
      info.size > 262144 ||
      selection.offset >= info.size ||
      (await realpath(dirname(lexical))) !== dirname(lexical)
    )
      throw new Error('文件范围不可读');
    const bytes = Buffer.alloc(selection.length);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, selection.offset);
    let start = 0;
    while (start < bytesRead && start < 3 && (bytes[start] & 0xc0) === 0x80) start++;
    // Streaming decode leaves an incomplete final code point out of the excerpt.
    const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, bytesRead), {
      stream: true,
    });
    if (!value) throw new Error('授权范围内没有完整文字');
    if (/[\x00-\x08]|-----BEGIN .*PRIVATE KEY-----|(?:password|api[_-]?key|token)\s*[:=]/i.test(value))
      throw new Error('所选片段不能带入对话');
    return value;
  } finally {
    await file.close();
  }
}
