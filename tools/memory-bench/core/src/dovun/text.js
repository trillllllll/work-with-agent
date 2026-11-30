// JS port of the text helpers Dovun's memory recall depends on.
// Source of truth: server/src/application/library/text.ts (normalizeWithMap/normalizeQuery, codePointLength)
// and server/src/application/knowledge.ts (readLabels). parity.js checks the source anchors at run time.
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

// Same class as text.ts `whitespace`: \s plus U+00A0, U+1680, U+2000..U+200A, U+2028, U+2029, U+202F, U+205F, U+3000.
// Built from code points so the file never depends on invisible characters.
const hex = (cp) => `\\u{${cp.toString(16)}}`;
const EXTRA_SPACES = [0x00a0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000].map(hex).join('');
const WHITESPACE = new RegExp(`[\\s${EXTRA_SPACES}${hex(0x2000)}-${hex(0x200a)}]`, 'u');

export function codePointLength(value) {
  return Array.from(value).length;
}

/** NFKC per grapheme, lowercase, trim, collapse whitespace runs to one space. Same output as normalizeWithMap().normalized. */
export function normalizeQuery(value) {
  const chars = [];
  for (const { segment } of segmenter.segment(value)) {
    for (const ch of Array.from(segment.normalize('NFKC').toLowerCase())) chars.push(ch);
  }
  let start = 0;
  let end = chars.length;
  while (start < end && WHITESPACE.test(chars[start])) start += 1;
  while (end > start && WHITESPACE.test(chars[end - 1])) end -= 1;
  let out = '';
  for (let i = start; i < end;) {
    if (WHITESPACE.test(chars[i])) {
      while (i < end && WHITESPACE.test(chars[i])) i += 1;
      out += ' ';
    } else {
      out += chars[i];
      i += 1;
    }
  }
  return out;
}

/** knowledge.ts readLabels: JSON array of strings, anything else → []. */
export function readLabels(value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
}
