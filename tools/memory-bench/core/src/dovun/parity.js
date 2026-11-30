// Drift guard between the JS port (recall.js, text.js) and Dovun's TS source.
// Checks, against the files in this checkout:
//   - every numeric `export const X = n;` in memory-recall.ts equals CONSTANTS[X] (and none are missing),
//   - STOP_BIGRAMS, TRIVIAL_PATTERN and RECALL_INDEX_HEADER are identical,
//   - a list of logic anchor lines is present verbatim (scope filter, ordering, scoring, gates, packing, cutoffs),
//   - identities.ts still says only `study` uses the domain policy (which skips memory recall).
// Returns { ok, problems, sourceHash }. sourceHash goes into the retriever version string.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../util.js';
import { CONSTANTS, RECALL_INDEX_HEADER, STOP_BIGRAMS, TRIVIAL_PATTERN } from './recall.js';

export const SOURCE_FILES = {
  recall: 'server/src/application/memory-recall.ts',
  text: 'server/src/application/library/text.ts',
  knowledge: 'server/src/application/knowledge.ts',
  identities: 'server/src/agent/identities.ts',
  assemble: 'server/src/agent/assemble.ts',
};

const BS = String.fromCharCode(92);
const U = (h) => `${BS}u${h}`;

const ANCHORS = {
  recall: [
    "const q = [...normalizeQuery(query)].slice(0, RECALL_QUERY_CHARS).join('');",
    "const segments = q.split(' ').filter(Boolean);",
    'if (units.length >= 3) {',
    'if (HAN_PAIR.test(fragment) && !STOP_BIGRAMS.has(fragment)) fragments.push(fragment);',
    '} else if (units.length === 2 && keep(segment) && !STOP_BIGRAMS.has(segment)) {',
    'const exactWords = segments.filter((segment) => codePointLength(segment) >= 2 && !SYMBOL_ONLY.test(segment));',
    "labels: normalizeQuery(row.labels.join(' ')),",
    'idf.set(fragment, Math.log(1 + (total - containing + 0.5) / (containing + 0.5)));',
    'const weight = inTitle ? 3 : inLabels ? 2 : inContent ? 1 : 0;',
    'score += (idf.get(fragment) ?? 0) * weight * (trigram ? 1 : RECALL_BIGRAM_WEIGHT);',
    'const exact = exactWords.some((word) => document.title.includes(word) || document.content.includes(word));',
    'const passed = exact || hits >= RECALL_MIN_HITS || titleBigramHits >= 1 || bigramHits >= RECALL_MIN_BIGRAM_HITS;',
    '.sort((left, right) => (right.score - left.score) || tieOrder(left, right))',
    '|| (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0)',
    `const SYMBOL_ONLY = /^[${BS}p{P}${BS}p{S}]+$/u;`,
    `const HAN_PAIR = /^${BS}p{Script=Han}{2}$/u;`,
    'return TRIVIAL_PATTERN.test(normalizeQuery(userText));',
    "return `${points.slice(0, Math.max(0, max - 1)).join('')}…`;",
    'const line = `- id=${entry.id} r${entry.revision} ${entry.kind} 《${clipPoints(entry.title, CORE_TITLE_CLIP)}》 ${clipPoints(entry.content, CORE_CONTENT_CLIP)}`;',
    `const line = \`- id=\${entry.id} r\${entry.revision} \${entry.kind} 《\${clipPoints(entry.title, RECALL_TITLE_CLIP)}》${BS}n  \${clipPoints(entry.content, RECALL_CONTENT_CLIP)}\`;`,
    'const line = `- 《${clipPoints(entry.title, RECALL_INDEX_TITLE_CLIP)}》`;',
    'const next = used + (lines.length ? 1 : 0) + codePointLength(line);',
    'let used = codePointLength(RECALL_INDEX_HEADER);',
    'const next = used + 1 + codePointLength(line);',
    'if (next > budget) continue;',
    "status: 'active',",
    'identityId: input.identityId,',
    'OR: [{ topicId: null }, ...(input.topicId ? [{ topicId: input.topicId }] : [])],',
    "orderBy: [{ importance: 'desc' }, { updatedAt: 'desc' }, { id: 'asc' }],",
    "const core = renderCore(candidates.filter((entry) => entry.kind === 'constraint' || entry.importance >= 5));",
    'const pool = candidates.filter((entry) => !coreIdSet.has(entry.id));',
    'if (isTrivialPrompt(input.userText)) {',
    'const rendered = renderRecall(pool);',
    'if (rendered.includedIds.length === pool.length) {',
    'const ranked = rankMemories(input.userText, pool);',
    'const floor = ranked.length ? ranked[0].score * RECALL_MIN_SCORE_RATIO : 0;',
    'const top = ranked.filter((item) => item.score >= floor).slice(0, RECALL_TOP_K)',
    'const index = renderIndex(pool.filter((entry) => !recalledIds.has(entry.id)));',
  ],
  text: [
    "const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });",
    `const whitespace = /[${BS}s${U('00a0')}${U('1680')}${U('2000')}-${U('200a')}${U('2028')}${U('2029')}${U('202f')}${U('205f')}${U('3000')}]/u;`,
    "const expanded = Array.from(segment.normalize('NFKC').toLowerCase());",
    'while (start < end && raw[start].space) start += 1;',
    'while (end > start && raw[end - 1].space) end -= 1;',
    "normalized += ' ';",
    'return normalizeWithMap(value).normalized;',
    'return Array.from(value).length;',
  ],
  knowledge: [
    "export function readLabels(value: string): string[] { const parsed = parseJson<unknown>(value, []); return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []; }",
  ],
  identities: [
    "export const assistantIdentityIds = ['work', 'study'] as const;",
    "contextPolicy: 'domain',",
    'return isAssistantIdentityId(value) ? identities[value] : identities.work;',
  ],
  assemble: [
    "const contextCleared = input.context.schemaVersion === 3 && input.context.mode === 'cleared';",
    "const topicId = !contextCleared && input.context.scope.kind === 'topic' ? input.context.scope.topicId : null;",
    "if (identity.contextPolicy === 'domain') {",
    'buildMemoryContext({ topicId, identityId, userText: input.userText }),',
  ],
};

export function readSources(repoRoot) {
  const sources = {};
  const missing = [];
  for (const [key, rel] of Object.entries(SOURCE_FILES)) {
    try {
      sources[key] = readFileSync(join(repoRoot, rel), 'utf8');
    } catch {
      missing.push(`缺少源码文件：${rel}`);
    }
  }
  return { sources, missing };
}

export function checkParity(repoRoot) {
  const { sources, missing } = readSources(repoRoot);
  if (missing.length) return { ok: false, problems: missing, sourceHash: null };
  return checkSources(sources);
}

/** Pure check over { recall, text, knowledge, identities, assemble } source strings. */
export function checkSources(sources) {
  const problems = [];
  const recall = sources.recall;
  const numeric = new Map([...recall.matchAll(/^export const ([A-Z_]+) = (-?\d+(?:\.\d+)?);$/gm)].map((m) => [m[1], Number(m[2])]));
  for (const [name, value] of numeric) {
    if (!(name in CONSTANTS)) problems.push(`TS 新增常量未移植：${name}=${value}`);
    else if (CONSTANTS[name] !== value) problems.push(`常量不一致：${name} TS=${value} port=${CONSTANTS[name]}`);
  }
  for (const name of Object.keys(CONSTANTS)) if (!numeric.has(name)) problems.push(`TS 中找不到常量：${name}`);

  const stop = recall.match(/export const STOP_BIGRAMS = new Set\(\[([\s\S]*?)\]\);/);
  if (!stop) problems.push('TS 中找不到 STOP_BIGRAMS');
  else {
    const tsSet = new Set([...stop[1].matchAll(/'([^']*)'/g)].map((m) => m[1]));
    const missing = [...tsSet].filter((w) => !STOP_BIGRAMS.has(w));
    const extra = [...STOP_BIGRAMS].filter((w) => !tsSet.has(w));
    if (missing.length || extra.length) problems.push(`STOP_BIGRAMS 不一致：TS 多 ${missing.join(',') || '无'}；port 多 ${extra.join(',') || '无'}`);
  }
  const trivial = recall.match(/^export const TRIVIAL_PATTERN = (\/.*\/[a-z]*);$/m);
  if (!trivial || trivial[1] !== TRIVIAL_PATTERN.toString()) problems.push('TRIVIAL_PATTERN 不一致');
  const header = recall.match(/^const RECALL_INDEX_HEADER = '([^']*)';$/m);
  if (!header || header[1] !== RECALL_INDEX_HEADER) problems.push('RECALL_INDEX_HEADER 不一致（影响标题索引预算）');

  for (const [key, list] of Object.entries(ANCHORS)) {
    for (const anchor of list) if (!sources[key].includes(anchor)) problems.push(`${SOURCE_FILES[key]} 缺少锚点：${anchor.slice(0, 80)}`);
  }
  const sourceHash = sha256(Object.keys(SOURCE_FILES).map((k) => sources[k]).join(String.fromCharCode(0))).slice(0, 12);
  return { ok: problems.length === 0, problems, sourceHash };
}
