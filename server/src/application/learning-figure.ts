import { DOMParser, XMLSerializer } from '@xmldom/xmldom';
import { createHash } from 'node:crypto';
import { sanitizeSvg } from '../agent/svg-sanitize.js';
import { DomainError } from '../domain/task.js';
import type { Prisma } from '@prisma/client';

// 学习主图：助手决定版式和关系，应用只认 data-node-id 标记的知识点。
// 保存前统一走 SVG 安全规则，并逐个核对标记是否是本主题仍在的知识点。

type Db = Pick<Prisma.TransactionClient, 'learningNode'>;
export type FigureRow = { id: string; mapId: string; svg: string; nodeIdsJson: string; structureHash: string; revision: number; updatedAt: string };
export type LearningFigureView = { svg: string; revision: number; nodeIds: string[]; stale: boolean; missingNodeIds: string[]; removedNodeIds: string[]; updatedAt: string };

const learningFailure = (code: string, message: string, status = 400) => new DomainError(code, message, status);
const NODE_ATTRIBUTE = 'data-node-id';
// Optional declared relationships, read by the client's learning map. Absent attributes mean "no declared relationships".
const EDGE_FROM = 'data-edge-from';
const EDGE_TO = 'data-edge-to';
export const FIGURE_EDGE_KINDS = ['solid', 'dashed', 'contain', 'metadata'] as const;
const LABEL_LIMIT = 120;

/** Kinds come from a closed list and labels are short single-line text; anything else is rejected rather than stored. */
function checkRelationMetadata(element: XmlElement, bad: Set<string>) {
  for (const name of ['data-edge-kind', 'data-legend-kind']) {
    if (!element.hasAttribute(name)) continue;
    const value = element.getAttribute(name) ?? '';
    if (!(FIGURE_EDGE_KINDS as readonly string[]).includes(value)) bad.add(`${name}="${value.slice(0, 40)}"`);
  }
  for (const name of ['data-edge-label', 'data-legend-label']) {
    if (!element.hasAttribute(name)) continue;
    const value = element.getAttribute(name) ?? '';
    // eslint-disable-next-line no-control-regex
    if ([...value].length > LABEL_LIMIT || /[\u0000-\u001f\u007f]/.test(value)) bad.add(name);
  }
  if (element.hasAttribute('data-legend-kind') !== element.hasAttribute('data-legend-label')) bad.add('data-legend-kind/data-legend-label');
}

type XmlElement = { getAttribute(name: string): string | null; setAttribute(name: string, value: string): void; hasAttribute(name: string): boolean; childNodes: ArrayLike<XmlElement>; nodeType: number };

type StructureNode = { id: string; parentId: string | null; kind: string; title: string; sortOrder: number };
export function figureStructureHash(nodes: StructureNode[]) {
  const structure = nodes.map(({ id, parentId, kind, title, sortOrder }) => ({ id, parentId, kind, title, sortOrder })).sort((a, b) => a.id.localeCompare(b.id));
  return createHash('sha256').update(JSON.stringify(structure)).digest('hex');
}
export async function readFigureStructure(tx: Db, mapId: string) {
  return tx.learningNode.findMany({ where: { mapId, deletedAt: null }, select: { id: true, parentId: true, kind: true, title: true, sortOrder: true } });
}

function walk(node: XmlElement, visit: (element: XmlElement) => void) {
  if (node.nodeType === 1) visit(node);
  for (let index = 0; index < (node.childNodes?.length ?? 0); index++) walk(node.childNodes[index], visit);
}

/** Sanitize, resolve placeholder ids from nodeRefs, then check every tag against the live items of this topic. */
export async function prepareFigure(tx: Db, mapId: string, source: string, nodeRefs: Record<string, string> = {}) {
  let clean: string;
  try { clean = sanitizeSvg(source); }
  catch (error) { throw learningFailure('INVALID_FIGURE', `学习主图不符合 SVG 安全规则：${error instanceof Error ? error.message : String(error)}`); }
  const document = new DOMParser().parseFromString(clean, 'image/svg+xml') as unknown as XmlElement & { documentElement: XmlElement };
  const structure = await readFigureStructure(tx, mapId);
  const live = new Set(structure.filter(item => item.kind === 'item').map(item => item.id));
  const found = new Set<string>();
  const unknown = new Set<string>();
  const resolve = (raw: string) => Object.prototype.hasOwnProperty.call(nodeRefs, raw) ? nodeRefs[raw] : raw;
  const edges: Array<{ element: XmlElement; from: string | null; to: string | null }> = [];
  const badMetadata = new Set<string>();
  walk(document.documentElement, element => {
    if (element.hasAttribute(EDGE_FROM) || element.hasAttribute(EDGE_TO)) edges.push({ element, from: element.getAttribute(EDGE_FROM), to: element.getAttribute(EDGE_TO) });
    checkRelationMetadata(element, badMetadata);
    if (!element.hasAttribute(NODE_ATTRIBUTE)) return;
    const raw = element.getAttribute(NODE_ATTRIBUTE) ?? '';
    const id = resolve(raw);
    if (!live.has(id)) { unknown.add(raw); return; }
    if (id !== raw) element.setAttribute(NODE_ATTRIBUTE, id);
    found.add(id);
  });
  if (unknown.size) throw learningFailure('INVALID_FIGURE_NODE', `学习主图引用了不属于这个主题的知识点：${[...unknown].slice(0, 5).join('、')}`);
  if (!found.size) throw learningFailure('INVALID_FIGURE', '学习主图至少要用 data-node-id 标出一个知识点');
  if (badMetadata.size) throw learningFailure('INVALID_FIGURE_EDGE', `学习主图的关系标注无效：${[...badMetadata].slice(0, 5).join('、')}`);
  // Declared relationships use the same placeholder mapping, and both ends must be points drawn in this figure.
  const dangling = new Set<string>();
  for (const edge of edges) {
    const from = edge.from === null ? null : resolve(edge.from), to = edge.to === null ? null : resolve(edge.to);
    if (from === null || to === null || from === to || !found.has(from) || !found.has(to)) { dangling.add(`${edge.from ?? '?'}→${edge.to ?? '?'}`); continue; }
    if (from !== edge.from) edge.element.setAttribute(EDGE_FROM, from);
    if (to !== edge.to) edge.element.setAttribute(EDGE_TO, to);
  }
  if (dangling.size) throw learningFailure('INVALID_FIGURE_EDGE', `学习主图的关系两端必须是图中画出的本主题知识点：${[...dangling].slice(0, 5).join('、')}`);
  // Re-run the policy so the stored text is canonical after the placeholder swap.
  const svg = sanitizeSvg(new XMLSerializer().serializeToString(document as never));
  return { svg, nodeIds: [...found].sort(), structureHash: figureStructureHash(structure) };
}

export function figureView(row: FigureRow | null, nodes: StructureNode[]): LearningFigureView | null {
  if (!row) return null;
  let nodeIds: string[] = [];
  try { const parsed = JSON.parse(row.nodeIdsJson); if (Array.isArray(parsed)) nodeIds = parsed.filter((id): id is string => typeof id === 'string'); } catch { nodeIds = []; }
  const liveItemIds = nodes.filter(node => node.kind === 'item').map(node => node.id);
  const drawn = new Set(nodeIds);
  const live = new Set(liveItemIds);
  const missingNodeIds = liveItemIds.filter(id => !drawn.has(id));
  const removedNodeIds = nodeIds.filter(id => !live.has(id));
  return { svg: row.svg, revision: row.revision, nodeIds, stale: row.structureHash !== figureStructureHash(nodes) || missingNodeIds.length > 0 || removedNodeIds.length > 0, missingNodeIds, removedNodeIds, updatedAt: row.updatedAt };
}
