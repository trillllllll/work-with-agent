import { describe, expect, it } from 'vitest';
import { figureDirectory, figureEmphasis, figureNodeState, figurePick, figureRelationRows, readFigureRelations, type FigureElement } from './learning-figure.js';
import type { LearningNode } from './learning-model.js';

const node = (id: string, kind: 'item' | 'topic', status = 'todo', parentId: string | null = null): LearningNode => ({ id, mapId: 'm', parentId, kind, title: id.toUpperCase(), detail: '', status, mastery: 0, sortOrder: 0, revision: 1, children: [] });
const nodes = [node('a', 'item', 'learning'), node('b', 'item', 'done'), node('g', 'topic')];

// Synthetic element tree with the same shape as a parsed SVG (no browser DOM in unit tests).
const el = (attributes: Record<string, string>, ...children: FigureElement[]): FigureElement => ({ nodeType: 1, getAttribute: name => attributes[name] ?? null, childNodes: children });
const textNode: FigureElement = { nodeType: 3, getAttribute: () => null, childNodes: [] };

describe('learning figure state', () => {
  it('colours tagged items by saved status and marks the current and selected ones', () => {
    expect(figureNodeState('a', nodes, 'a', 'b')).toEqual({ status: 'learning', current: true, selected: false, title: 'A' });
    expect(figureNodeState('b', nodes, 'a', 'b')).toMatchObject({ status: 'done', selected: true });
  });
  it('treats unknown ids and groups as missing and never opens them', () => {
    expect(figureNodeState('zzz', nodes)).toBeNull();
    expect(figureNodeState('g', nodes)).toBeNull();
    expect(figurePick('zzz', nodes)).toBeNull();
    expect(figurePick('g', nodes)).toBeNull();
    expect(figurePick(undefined, nodes)).toBeNull();
    expect(figurePick('a', nodes)).toBe('a');
  });
});

describe('declared figure relationships', () => {
  const tree = [node('zone', 'topic'), node('broker', 'item', 'learning', 'zone'), node('bundle', 'item', 'review', 'zone'), node('ledger', 'item', 'todo'), node('meta', 'item', 'todo'), node('loose', 'item')];
  const declared = el({},
    el({ 'data-legend-kind': 'dashed', 'data-legend-label': 'Service / ownership' }),
    el({ 'data-node-id': 'ledger' }, textNode),
    el({ 'data-node-id': 'broker' }, el({ 'data-node-id': 'bundle' })),
    el({ 'data-node-id': 'meta' }),
    el({ 'data-edge-from': 'broker', 'data-edge-to': 'bundle', 'data-edge-kind': 'dashed', 'data-edge-label': ' owns \n (movable) ' }),
    el({ 'data-edge-from': 'broker', 'data-edge-to': 'ledger', 'data-edge-kind': 'solid' }),
    el({ 'data-edge-from': 'meta', 'data-edge-to': 'broker', 'data-edge-kind': 'curvy' }),
    el({ 'data-edge-from': 'broker', 'data-edge-to': 'gone', 'data-edge-kind': 'solid' }),
    el({ 'data-edge-from': 'loose', 'data-edge-to': 'broker', 'data-edge-kind': 'solid' }),
    el({ 'data-edge-from': 'zone', 'data-edge-to': 'broker', 'data-edge-kind': 'contain' }),
    el({ 'data-edge-from': 'ledger', 'data-edge-to': 'meta', 'data-edge-kind': 'metadata' }),
  );

  it('reads drawn points in figure order and keeps only edges between drawn items', () => {
    const relations = readFigureRelations(declared, tree);
    expect(relations.order).toEqual(['ledger', 'broker', 'bundle', 'meta']);
    // Keys follow the position among all data-edge-from elements, so the renderer finds the same element.
    expect(relations.edges.map(edge => [edge.key, edge.from, edge.to, edge.kind])).toEqual([
      ['edge-0', 'broker', 'bundle', 'dashed'], ['edge-1', 'broker', 'ledger', 'solid'], ['edge-2', 'meta', 'broker', 'unspecified'], ['edge-6', 'ledger', 'meta', 'metadata'],
    ]);
    expect(relations.edges[0].label).toBe('owns (movable)');
    expect(relations.ignored).toBe(3); // unknown id, undrawn item, and a group (topics are never knowledge points)
    expect(relations.legend).toEqual({ dashed: 'Service / ownership' });
  });

  it('does not infer anything from nesting or appearance in an unlabelled figure', () => {
    const plain = el({}, el({ 'data-node-id': 'broker', stroke: '#000', 'stroke-dasharray': '4 2' }, el({ 'data-node-id': 'bundle' })), el({ 'data-node-id': 'ledger' }));
    const relations = readFigureRelations(plain, tree);
    expect(relations).toEqual({ order: ['broker', 'bundle', 'ledger'], edges: [], legend: {}, ignored: 0 });
    expect(figureEmphasis(relations, 'broker')).toBeNull();
    expect(figureRelationRows(relations, 'broker')).toEqual([]);
    expect(readFigureRelations(null, tree).order).toEqual([]);
  });

  it('lists a point\'s relationships outgoing first and emphasises only declared neighbours', () => {
    const relations = readFigureRelations(declared, tree);
    expect(figureRelationRows(relations, 'broker').map(row => [row.otherId, row.outgoing])).toEqual([['bundle', true], ['ledger', true], ['meta', false]]);
    expect(figureEmphasis(relations, 'broker')).toEqual({ nodeIds: ['broker', 'bundle', 'ledger', 'meta'], edgeKeys: ['edge-0', 'edge-1', 'edge-2'] });
    expect(figureEmphasis(relations, undefined, 'metadata')).toEqual({ nodeIds: ['ledger', 'meta'], edgeKeys: ['edge-6'] });
    expect(figureEmphasis(relations, undefined, 'all')).toBeNull();
    // A selection that is not drawn here falls back to the kind filter instead of dimming everything.
    expect(figureEmphasis(relations, 'loose', 'solid')).toEqual({ nodeIds: ['broker', 'ledger'], edgeKeys: ['edge-1'] });
  });

  it('indexes the same figure, grouped by saved archive group, without adding undrawn points', () => {
    const relations = readFigureRelations(declared, tree);
    const groups = figureDirectory(relations.order, tree);
    expect(groups.map(group => [group.id, group.title, group.items.map(item => item.id)])).toEqual([['', '', ['ledger', 'meta']], ['zone', 'ZONE', ['broker', 'bundle']]]);
    expect(groups.flatMap(group => group.items).some(item => item.id === 'loose')).toBe(false);
  });
});
