import { selectionSchema, type Selection } from '../node-agent/personal-read.js';

export type DeviceIntent = { project: string; selection: Selection };

// Only accept whole, explicit read requests. Model text never enters this parser.
export function deviceIntent(question: string): DeviceIntent | undefined {
  const text = question.trim().replace(/[。！？!?]$/, '');
  const zhRequest = text.replace(/^(?:请\s*)?(?:帮我\s*)?(?:查(?:看|一下)?|读取|看一下)\s*/, '');
  const zhBranch = zhRequest === text ? null : /^(.+?)\s*(?:项目\s*)?(?:的\s*)?当前\s*(?:Git\s*)?分支(?:名)?$/i.exec(zhRequest);
  const enBranch = /^(?:please\s+)?(?:check|show|read)\s+(?:the\s+)?current\s+(?:git\s+)?branch\s+(?:of|for|in)\s+(.+)$/i.exec(text);
  const branch = zhBranch ?? enBranch;
  const file = /^(?:请\s*)?(?:帮我\s*)?(?:读取|查看)\s+(.+?)\s+(?:文件\s+)?([^\s]+\.(?:md|txt))\s+(?:从字节\s*|字节\s*)(\d+)\s*(?:开始\s*)?(?:读取\s*|起\s*)?(\d+)\s*字节$/i.exec(text);
  const project = (branch?.[1] ?? file?.[1])?.trim();
  if (!project || project.length > 96 || !/^[\p{L}\p{N}][\p{L}\p{N} _.-]*$/u.test(project)) return;
  if (branch) return { project, selection: { kind: 'branch' } };
  if (file) {
    const selection = selectionSchema.safeParse({ kind: 'text', path: file[2], offset: Number(file[3]), length: Number(file[4]) });
    if (selection.success) return { project, selection: selection.data };
  }
}
