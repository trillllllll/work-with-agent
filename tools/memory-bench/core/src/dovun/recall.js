// Offline JS port of Dovun's production memory recall (server/src/application/memory-recall.ts).
// Pure functions only. The DB read in buildMemoryContext is replaced by an explicit candidate list that the
// caller reconstructs from a snapshot as of asOf (see snapshot-memories.js).
// parity.js compares constants, STOP_BIGRAMS, TRIVIAL_PATTERN, header text and logic anchors against the TS source
// before every run; any drift makes the run refuse to start.
import { codePointLength, normalizeQuery } from './text.js';

export const PORT_VERSION = '1';

export const CONSTANTS = Object.freeze({
  CORE_BUDGET: 600,
  CORE_TITLE_CLIP: 60,
  CORE_CONTENT_CLIP: 80,
  RECALL_BUDGET: 1200,
  RECALL_TOP_K: 5,
  RECALL_TITLE_CLIP: 60,
  RECALL_CONTENT_CLIP: 240,
  RECALL_QUERY_CHARS: 300,
  RECALL_MIN_HITS: 2,
  RECALL_BIGRAM_WEIGHT: 0.5,
  RECALL_MIN_BIGRAM_HITS: 2,
  RECALL_MIN_SCORE_RATIO: 0.2,
  RECALL_INDEX_BUDGET: 500,
  RECALL_INDEX_TITLE_CLIP: 30,
  SEARCH_TOP_CLIP: 2000,
  SEARCH_CLIP: 240,
});

export const STOP_BIGRAMS = new Set([
  '什么', '怎么', '怎样', '为什', '么样', '是不', '不是', '我们', '你们', '他们', '这个', '那个', '这些', '那些',
  '一下', '一个', '有没', '没有', '可以', '现在', '时候', '之前', '之后', '如何', '哪些', '哪个', '还是', '就是',
  '但是', '因为', '所以', '如果', '是否', '能不', '不能', '应该', '需要', '一般', '这边', '那边', '这块', '东西',
  '一起', '的时', '候的', '了吗', '的吗', '是什', '么的', '有什', '么规', '要怎', '该怎', '么做', '么办',
]);
export const TRIVIAL_PATTERN = /^(好的?|嗯+|ok|okay|谢谢|多谢|thanks?|thx|收到|可以|行|是的?|对)[。！!.~\s]*$/i;
export const RECALL_INDEX_HEADER = '以下记忆未注入正文，只列标题；问题相关时用 memory_read 的 search 按标题查找后再读取：';

const C = CONSTANTS;
const SYMBOL_ONLY = /^[\p{P}\p{S}]+$/u;
const HAN_PAIR = /^\p{Script=Han}{2}$/u;

function clipPoints(text, max) {
  const points = [...text];
  if (points.length <= max) return text;
  return `${points.slice(0, Math.max(0, max - 1)).join('')}…`;
}

export function isTrivialPrompt(userText) {
  return TRIVIAL_PATTERN.test(normalizeQuery(userText));
}

/** importance desc, updatedAt desc, id asc (string comparison, as in the TS source). */
export function tieOrder(left, right) {
  return (right.importance - left.importance)
    || (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0)
    || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
}

export function rankMemories(query, candidates) {
  const q = [...normalizeQuery(query)].slice(0, C.RECALL_QUERY_CHARS).join('');
  const segments = q.split(' ').filter(Boolean);
  const fragments = [];
  const keep = (fragment) => !SYMBOL_ONLY.test(fragment);
  for (const segment of segments) {
    const units = [...segment];
    if (units.length >= 3) {
      for (let index = 0; index + 3 <= units.length; index += 1) {
        const fragment = units.slice(index, index + 3).join('');
        if (keep(fragment)) fragments.push(fragment);
      }
      for (let index = 0; index + 2 <= units.length; index += 1) {
        const fragment = units.slice(index, index + 2).join('');
        if (HAN_PAIR.test(fragment) && !STOP_BIGRAMS.has(fragment)) fragments.push(fragment);
      }
    } else if (units.length === 2 && keep(segment) && !STOP_BIGRAMS.has(segment)) {
      fragments.push(segment);
    }
  }
  const uniqueFragments = [...new Set(fragments)];
  const threeGrams = new Set(uniqueFragments.filter((fragment) => codePointLength(fragment) === 3));
  const exactWords = segments.filter((segment) => codePointLength(segment) >= 2 && !SYMBOL_ONLY.test(segment));
  if (!uniqueFragments.length && !exactWords.length) return [];

  const documents = candidates.map((row) => ({
    row,
    title: normalizeQuery(row.title),
    labels: normalizeQuery(row.labels.join(' ')),
    content: normalizeQuery(row.content),
  }));
  const total = documents.length;
  const idf = new Map();
  for (const fragment of uniqueFragments) {
    let containing = 0;
    for (const document of documents) {
      if (document.title.includes(fragment) || document.labels.includes(fragment) || document.content.includes(fragment)) containing += 1;
    }
    idf.set(fragment, Math.log(1 + (total - containing + 0.5) / (containing + 0.5)));
  }

  const scored = documents.map((document) => {
    let score = 0;
    let hits = 0;
    let bigramHits = 0;
    let titleBigramHits = 0;
    for (const fragment of uniqueFragments) {
      const inTitle = document.title.includes(fragment);
      const inLabels = document.labels.includes(fragment);
      const inContent = document.content.includes(fragment);
      const weight = inTitle ? 3 : inLabels ? 2 : inContent ? 1 : 0;
      if (!weight) continue;
      const trigram = threeGrams.has(fragment);
      score += (idf.get(fragment) ?? 0) * weight * (trigram ? 1 : C.RECALL_BIGRAM_WEIGHT);
      if (trigram) hits += 1;
      else {
        bigramHits += 1;
        if (inTitle) titleBigramHits += 1;
      }
    }
    const exact = exactWords.some((word) => document.title.includes(word) || document.content.includes(word));
    const passed = exact || hits >= C.RECALL_MIN_HITS || titleBigramHits >= 1 || bigramHits >= C.RECALL_MIN_BIGRAM_HITS;
    return { id: document.row.id, score, hits, exact, passed, importance: document.row.importance, updatedAt: document.row.updatedAt };
  });

  return scored
    .filter((item) => item.passed)
    .sort((left, right) => (right.score - left.score) || tieOrder(left, right))
    .map(({ id, score, hits, exact }) => ({ id, score, hits, exact }));
}

function pack(entries, budget, lineOf, start = 0, sep = (n) => (n ? 1 : 0)) {
  const includedIds = [];
  let used = start;
  let n = 0;
  for (const entry of entries) {
    const next = used + sep(n) + codePointLength(lineOf(entry));
    if (next > budget) continue;
    includedIds.push(entry.id);
    used = next;
    n += 1;
  }
  return { includedIds, used };
}

export function renderCore(entries, budget = C.CORE_BUDGET) {
  if (!entries.length) return { includedIds: [] };
  return pack(entries, budget, (e) => `- id=${e.id} r${e.revision} ${e.kind} 《${clipPoints(e.title, C.CORE_TITLE_CLIP)}》 ${clipPoints(e.content, C.CORE_CONTENT_CLIP)}`);
}

export function renderRecall(entries, budget = C.RECALL_BUDGET) {
  return pack(entries, budget, (e) => `- id=${e.id} r${e.revision} ${e.kind} 《${clipPoints(e.title, C.RECALL_TITLE_CLIP)}》\n  ${clipPoints(e.content, C.RECALL_CONTENT_CLIP)}`);
}

export function renderIndex(entries, budget = C.RECALL_INDEX_BUDGET) {
  // Index lines always add a 1-char separator (joined after the header line).
  return pack(entries, budget, (e) => `- 《${clipPoints(e.title, C.RECALL_INDEX_TITLE_CLIP)}》`, codePointLength(RECALL_INDEX_HEADER), () => 1);
}

/**
 * Same decisions as buildMemoryContext, minus the DB read and the prompt text.
 * candidates: rows already filtered to {identity, status active, inbox + current topic} and ordered
 * importance desc, updatedAt desc, id asc — exactly what the Prisma query returns.
 */
export function selectMemoryContext(candidates, userText) {
  const core = renderCore(candidates.filter((entry) => entry.kind === 'constraint' || entry.importance >= 5));
  const coreIdSet = new Set(core.includedIds);
  const pool = candidates.filter((entry) => !coreIdSet.has(entry.id));
  const base = { candidates: candidates.length, coreIds: core.includedIds };
  if (isTrivialPrompt(userText)) return { ...base, recallIds: [], indexIds: [], skipped: 'trivial' };
  const rendered = renderRecall(pool);
  if (rendered.includedIds.length === pool.length) return { ...base, recallIds: rendered.includedIds, indexIds: [], skipped: 'all-fit' };
  const ranked = rankMemories(userText, pool);
  const floor = ranked.length ? ranked[0].score * C.RECALL_MIN_SCORE_RATIO : 0;
  const byId = new Map(candidates.map((entry) => [entry.id, entry]));
  const top = ranked.filter((item) => item.score >= floor).slice(0, C.RECALL_TOP_K).map((item) => byId.get(item.id)).filter(Boolean);
  const recall = renderRecall(top);
  const recalled = new Set(recall.includedIds);
  const index = renderIndex(pool.filter((entry) => !recalled.has(entry.id)));
  return { ...base, recallIds: recall.includedIds, indexIds: index.includedIds, skipped: null };
}
