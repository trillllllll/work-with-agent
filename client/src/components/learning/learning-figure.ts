import type { LearningNode } from './learning-model.js';

export type LearningFigureView = { svg: string; revision: number; nodeIds: string[]; stale: boolean; missingNodeIds: string[]; removedNodeIds: string[]; updatedAt: string };

export type FigureNodeState = { status: string; current: boolean; selected: boolean; title: string } | null;

/** How one tagged shape should look. Unknown or removed ids render dimmed and are not clickable. */
export function figureNodeState(id: string, nodes: LearningNode[], currentId?: string, selectedId?: string): FigureNodeState {
  const node = nodes.find(item => item.id === id && item.kind === 'item');
  if (!node) return null;
  return { status: node.status, current: node.id === currentId, selected: node.id === selectedId, title: node.title };
}

/** Only knowledge points of this topic can be opened from the figure. */
export function figurePick(id: string | null | undefined, nodes: LearningNode[]) {
  if (!id) return null;
  return nodes.some(node => node.id === id && node.kind === 'item') ? id : null;
}

/**
 * Relationships an authored figure declares explicitly. Nothing is inferred from strokes, colours,
 * dash patterns or geometric nesting: a figure without these attributes simply has no relationships.
 *   <g data-edge-from="<item id>" data-edge-to="<item id>" data-edge-kind="solid|dashed|contain|metadata" data-edge-label="…">
 *   <g data-legend-kind="dashed" data-legend-label="服务/所有权">   (optional meaning of a kind in this figure)
 * `contain` reads "from contains to". A missing or unknown kind is kept as `unspecified`.
 */
export const FIGURE_EDGE_KINDS = ['solid', 'dashed', 'contain', 'metadata'] as const;
export type FigureEdgeKind = typeof FIGURE_EDGE_KINDS[number] | 'unspecified';
export type FigureEdge = { key: string; from: string; to: string; kind: FigureEdgeKind; label: string };
export type FigureRelations = { order: string[]; edges: FigureEdge[]; legend: Partial<Record<FigureEdgeKind, string>>; ignored: number };
export type FigureRelationRow = { edge: FigureEdge; otherId: string; outgoing: boolean };

/** The subset of DOM shared by browser elements and test doubles. */
export type FigureElement = { nodeType: number; getAttribute(name: string): string | null; childNodes: ArrayLike<unknown> };

const LABEL_LIMIT = 120;
const text = (value: string | null) => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, LABEL_LIMIT);

function walkFigure(node: FigureElement, visit: (element: FigureElement) => void) {
  if (node.nodeType === 1) visit(node);
  for (let index = 0; index < (node.childNodes?.length ?? 0); index++) walkFigure(node.childNodes[index] as FigureElement, visit);
}

/**
 * Read drawn knowledge points (document order) and declared relationships from a sanitized figure.
 * Edges are keyed by their position among all `data-edge-from` elements so the renderer can find
 * the same element again. Edges whose ends are not live items drawn in this figure are dropped and counted.
 */
export function readFigureRelations(root: FigureElement | null | undefined, nodes: LearningNode[]): FigureRelations {
  const result: FigureRelations = { order: [], edges: [], legend: {}, ignored: 0 };
  if (!root) return result;
  const items = new Set(nodes.filter(node => node.kind === 'item').map(node => node.id));
  const drawn = new Set<string>();
  const declared: Array<Omit<FigureEdge, 'kind'> & { kind: string }> = [];
  let index = 0;
  walkFigure(root, element => {
    const id = element.getAttribute('data-node-id');
    if (id && items.has(id) && !drawn.has(id)) { drawn.add(id); result.order.push(id); }
    const from = element.getAttribute('data-edge-from');
    if (from !== null) declared.push({ key: `edge-${index++}`, from, to: element.getAttribute('data-edge-to') ?? '', kind: (element.getAttribute('data-edge-kind') ?? '').trim(), label: text(element.getAttribute('data-edge-label')) });
    const legendKind = element.getAttribute('data-legend-kind')?.trim(), legendLabel = text(element.getAttribute('data-legend-label'));
    if (legendKind && legendLabel && (FIGURE_EDGE_KINDS as readonly string[]).includes(legendKind)) result.legend[legendKind as FigureEdgeKind] ??= legendLabel;
  });
  for (const edge of declared) {
    if (!drawn.has(edge.from) || !drawn.has(edge.to) || edge.from === edge.to) { result.ignored++; continue; }
    result.edges.push({ ...edge, kind: (FIGURE_EDGE_KINDS as readonly string[]).includes(edge.kind) ? edge.kind as FigureEdgeKind : 'unspecified' });
  }
  return result;
}

/** Every declared relationship touching one knowledge point, outgoing first, in figure order. */
export function figureRelationRows(relations: FigureRelations, nodeId: string): FigureRelationRow[] {
  const rows = relations.edges.filter(edge => edge.from === nodeId || edge.to === nodeId).map(edge => ({ edge, otherId: edge.from === nodeId ? edge.to : edge.from, outgoing: edge.from === nodeId }));
  return [...rows.filter(row => row.outgoing), ...rows.filter(row => !row.outgoing)];
}

/** What to emphasise: a selected point and its declared neighbours, or every edge of one kind. Null means nothing is dimmed. */
export function figureEmphasis(relations: FigureRelations, selectedId?: string, kind?: string): { nodeIds: string[]; edgeKeys: string[] } | null {
  if (!relations.edges.length) return null;
  if (selectedId && relations.order.includes(selectedId)) {
    const edges = relations.edges.filter(edge => edge.from === selectedId || edge.to === selectedId);
    return { nodeIds: [...new Set([selectedId, ...edges.flatMap(edge => [edge.from, edge.to])])], edgeKeys: edges.map(edge => edge.key) };
  }
  if (kind && kind !== 'all') {
    const edges = relations.edges.filter(edge => edge.kind === kind);
    return { nodeIds: [...new Set(edges.flatMap(edge => [edge.from, edge.to]))], edgeKeys: edges.map(edge => edge.key) };
  }
  return null;
}

/**
 * The directory indexes the drawn points only, in figure order, grouped under their saved archive
 * group (the real parent topic). The grouping is filing, not a prerequisite or study order.
 */
export function figureDirectory(order: string[], nodes: LearningNode[]) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const groups: Array<{ id: string; title: string; items: LearningNode[] }> = [];
  for (const id of order) {
    const node = byId.get(id);
    if (!node) continue;
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    const groupId = parent?.kind === 'topic' ? parent.id : '';
    let group = groups.find(item => item.id === groupId);
    if (!group) { group = { id: groupId, title: parent?.kind === 'topic' ? parent.title : '', items: [] }; groups.push(group); }
    group.items.push(node);
  }
  return groups;
}

/** Inline SVGs share the page's id space. Prefix ids and their url(#…)/href references so two figures never collide. */
export function scopeSvgIds(svg: string, prefix: string) {
  if (typeof DOMParser === 'undefined' || !svg.includes('id=')) return svg;
  const document = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const ids = new Map<string, string>();
  document.querySelectorAll('[id]').forEach(element => { const next = `${prefix}-${element.id}`; ids.set(element.id, next); element.id = next; });
  if (!ids.size) return svg;
  document.querySelectorAll('*').forEach(element => {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name === 'id') continue;
      const replaced = attribute.value.replace(/url\(#([^)]+)\)/g, (match, id: string) => ids.has(id) ? `url(#${ids.get(id)})` : match)
        .replace(/^#(.+)$/, (match, id: string) => (attribute.name === 'href' || attribute.name === 'xlink:href') && ids.has(id) ? `#${ids.get(id)}` : match);
      if (replaced !== attribute.value) element.setAttribute(attribute.name, replaced);
    }
  });
  return new XMLSerializer().serializeToString(document.documentElement);
}
