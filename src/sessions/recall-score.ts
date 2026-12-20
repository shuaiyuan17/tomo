/**
 * Scoring for `recall_conversation`: rare tokens count more, and a query's
 * words need not appear together or in order. No dictionary: words are
 * lowercased letter/digit runs of two or more, matched whole (`id` misses
 * `idea`); Han/kana runs give overlapping two-character pieces matched as
 * substrings, dropping pieces with a very common function character (so
 * "搬家的时间" is 搬家 + 时间). A query that cuts to nothing matches as a whole
 * substring. Weights come from the scan itself; a message scores its best over
 * the phrasings, plus `PHRASE_BONUS` for a verbatim match.
 */

/** Function characters that make a two-character piece worthless. */
const FUNCTION_CHARS = new Set("的了是在和吗呢吧啊么");

/** A message must reach this score to be kept. */
const RECALL_MIN_SCORE = 0.5;
/** Added when the whole query appears verbatim in the message. */
const PHRASE_BONUS = 0.5;
/** A query with at least this many tokens needs `MIN_HITS_LONG_QUERY` hits. */
const LONG_QUERY_TOKENS = 3;
const MIN_HITS_LONG_QUERY = 2;
/** Tokens kept per query: a pasted paragraph must not turn every message into
 *  dozens of substring tests. */
const MAX_TOKENS_PER_QUERY = 32;
/** Counts of one or two are noise: without a ceiling, a piece seen once outweighs the real words beside it. */
const RARITY_CEILING = 1000;

/** The clock is read only between messages, so one message's cost is bounded here; longer is a pasted log, not conversation. */
export const RECALL_MAX_SCORED_CHARS = 100_000;

const SPACELESS_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;
/** One run of spaceless-script characters, or one run of other word characters. */
const SEGMENT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}\p{M}])+/gu;

type RecallTokenKind =
  /** A word: matched whole, never inside a longer word. */
  | "word"
  /** A two-character piece (or a lone character) of a spaceless script: matched as a substring. */
  | "piece"
  /** The whole query, for a query that cut to no tokens: matched as a substring. */
  | "whole";

export interface RecallToken {
  text: string;
  kind: RecallTokenKind;
  /** May straddle two words ("搬家时间" gives 家时): when nothing holds it, it is dropped from the query, not counted as a rare miss. */
  maybeArtefact: boolean;
}

/** The code point starting at `index` (a lone surrogate is returned as is). */
function charAt(text: string, index: number): string {
  const code = text.codePointAt(index);
  return code === undefined ? "" : String.fromCodePoint(code);
}

/** The code point ending just before `index`. */
function charBefore(text: string, index: number): string {
  if (index <= 0) return "";
  const low = text.charCodeAt(index - 1);
  if (low >= 0xdc00 && low <= 0xdfff && index >= 2) {
    const high = text.charCodeAt(index - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(index - 2, index);
  }
  return text.charAt(index - 1);
}

/** Is `char` part of a word, i.e. a letter, digit or mark outside the spaceless scripts? */
function isWordChar(char: string): boolean {
  if (char === "") return false;
  const code = char.charCodeAt(0);
  if (code < 128) {
    return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || (code >= 65 && code <= 90);
  }
  return WORD_CHAR.test(char) && !SPACELESS_CHAR.test(char);
}

/** Less a word the cut would split: half of "ramenshop" would read as "ramen". */
function scoredPart(content: string): string {
  let end = RECALL_MAX_SCORED_CHARS;
  if (isWordChar(charAt(content, end)) || (content.charCodeAt(end) >= 0xdc00 && content.charCodeAt(end) <= 0xdfff)) {
    // A word runs across the cut. Words are short; one that is not is given
    // up on after a bounded look rather than walked to its start.
    const floor = end - 1000;
    while (end > floor && isWordChar(charBefore(content, end))) end -= charBefore(content, end).length;
  }
  return content.slice(0, end);
}

/** In place: lowercasing can lengthen the string ("İ"), and the excerpt is cut from the original. */
function mapToOriginal(text: string, hits: readonly TokenHit[]): void {
  const order = [...hits].sort((a, b) => a.at - b.at);
  let next = 0;
  let original = 0;
  let lowered = 0;
  for (const char of text) {
    const end = lowered + char.toLowerCase().length;
    for (let hit = order[next]; hit !== undefined && hit.at < end; hit = order[++next]) hit.at = original;
    if (next === order.length) return;
    lowered = end;
    original += char.length;
  }
  for (const hit of order.slice(next)) hit.at = original;
}

/** Empty for a query with nothing to cut ("的", "a", "!!"). */
export function tokenizeRecallQuery(query: string): RecallToken[] {
  const tokens: RecallToken[] = [];
  const seen = new Set<string>();
  const add = (text: string, kind: RecallTokenKind, maybeArtefact: boolean): void => {
    const id = `${kind}:${text}`;
    if (seen.has(id)) return;
    seen.add(id);
    tokens.push({ text, kind, maybeArtefact });
  };
  for (const [segment] of query.toLowerCase().matchAll(SEGMENT)) {
    const chars = Array.from(segment);
    const [first, ...rest] = chars;
    if (first === undefined) continue;
    if (!SPACELESS_CHAR.test(first)) {
      if (chars.length >= 2) add(segment, "word", false);
      continue;
    }
    if (rest.length === 0) {
      if (!FUNCTION_CHARS.has(first)) add(first, "piece", false);
      continue;
    }
    let previous = first;
    for (const char of rest) {
      if (!FUNCTION_CHARS.has(previous) && !FUNCTION_CHARS.has(char)) add(previous + char, "piece", chars.length >= 3);
      previous = char;
    }
  }
  return tokens.slice(0, MAX_TOKENS_PER_QUERY);
}

/** Both lowercase. `wholeWords`: not glued to more word characters; spaceless-script characters are not word characters ("那个offer"). */
export function findIn(haystack: string, needle: string, wholeWords: boolean): number {
  let at = haystack.indexOf(needle);
  if (!wholeWords) return at;
  const guardStart = isWordChar(charAt(needle, 0));
  const guardEnd = isWordChar(charBefore(needle, needle.length));
  while (at !== -1) {
    const end = at + needle.length;
    const gluedBefore = guardStart && isWordChar(charBefore(haystack, at));
    const gluedAfter = guardEnd && isWordChar(charAt(haystack, end));
    if (!gluedBefore && !gluedAfter) return at;
    // An occurrence that starts inside a word: skip to that word's end, since
    // stepping one place at a time is quadratic on a long run of one character.
    let next = at + 1;
    if (gluedBefore) {
      while (next < haystack.length && isWordChar(charAt(haystack, next))) next++;
    }
    at = haystack.indexOf(needle, next);
  }
  return -1;
}

/** A token of the scorer's table, shared by every query that cut it. */
interface TableToken extends RecallToken {
  /** How many observed messages hold it. */
  holders: number;
  /** Scratch for `results`: where the current candidate holds it, -1 when it doesn't. */
  where: number;
}

/** A token one message holds, and where it first appears. */
interface TokenHit {
  token: TableToken;
  at: number;
}

interface ScoredQuery {
  /** The query lowercased and trimmed, for the verbatim bonus. */
  phrase: string;
  /** Whether a verbatim occurrence must stand clear of other word characters
   *  (false for a query matched as a plain substring). */
  wholeWords: boolean;
  tokens: TableToken[];
}

interface Candidate<T> {
  item: T;
  hits: TokenHit[];
  /** Bit i set: query i appears verbatim. */
  phraseMask: number;
}

interface RecallScoredHit<T> {
  item: T;
  /** 0..1 for the share of the query matched, up to 1.5 with the verbatim bonus. */
  score: number;
  /** Index in the message text of the first matched token, for the excerpt. */
  matchIndex: number;
}

export interface RecallScoredResult<T> {
  /** The best `limit` hits, in the caller's newest-first order reversed (oldest first). */
  hits: RecallScoredHit<T>[];
  /** How many messages passed the filter, before `limit`. */
  matched: number;
}

/** `observe` every message in the window, matching or not (weights count all), then `results` once. */
export class RecallScorer<T> {
  private readonly table: TableToken[] = [];
  private readonly queries: ScoredQuery[] = [];
  private readonly candidates: Candidate<T>[] = [];
  private observed = 0;
  private clipped = 0;

  constructor(queries: readonly string[]) {
    const index = new Map<string, TableToken>();
    const intern = (token: RecallToken): TableToken => {
      const id = `${token.kind}:${token.text}`;
      const known = index.get(id);
      if (known !== undefined) {
        // The same piece cut from a short run in another phrasing is a word
        // the caller typed on its own: not an artefact anywhere.
        if (!token.maybeArtefact) known.maybeArtefact = false;
        return known;
      }
      const entry: TableToken = { ...token, holders: 0, where: -1 };
      index.set(id, entry);
      this.table.push(entry);
      return entry;
    };
    for (const raw of queries) {
      const phrase = raw.trim().toLowerCase();
      if (phrase === "") continue;
      const tokens = tokenizeRecallQuery(phrase);
      if (tokens.length === 0) {
        this.queries.push({ phrase, wholeWords: false, tokens: [intern({ text: phrase, kind: "whole", maybeArtefact: false })] });
        continue;
      }
      this.queries.push({ phrase, wholeWords: true, tokens: tokens.map(intern) });
    }
  }

  /** How many observed messages were longer than `RECALL_MAX_SCORED_CHARS`
   *  and scored on their beginning only. */
  get clippedMessages(): number {
    return this.clipped;
  }

  /** True when no query was usable; nothing can match. */
  get isEmpty(): boolean {
    return this.queries.length === 0;
  }

  /** Count one message of the search window, and keep it if it holds any token. */
  observe(item: T, content: string): void {
    this.observed++;
    if (content.length > RECALL_MAX_SCORED_CHARS) {
      this.clipped++;
      content = scoredPart(content);
    }
    const lower = content.toLowerCase();
    let hits: TokenHit[] | null = null;
    for (const token of this.table) {
      const at = findIn(lower, token.text, token.kind === "word");
      if (at === -1) continue;
      token.holders++;
      (hits ??= []).push({ token, at });
    }
    if (hits === null) return;
    if (lower.length !== content.length) mapToOriginal(content, hits);
    let phraseMask = 0;
    for (const [q, query] of this.queries.entries()) {
      // Verbatim implies every token is there, so the cheap test goes first.
      if (!query.tokens.every((t) => hits.some((hit) => hit.token === t))) continue;
      if (findIn(lower, query.phrase, query.wholeWords) !== -1) phraseMask |= 1 << q;
    }
    this.candidates.push({ item, hits, phraseMask });
  }

  /** `newestFirst` breaks ties toward the newer message; the result is oldest first. */
  results(limit: number, newestFirst: (a: T, b: T) => number): RecallScoredResult<T> {
    const scored: RecallScoredHit<T>[] = [];

    const plans = this.queries.map((query, q) => {
      const tokens = query.tokens
        .filter((t) => !(t.maybeArtefact && t.holders === 0))
        .map((token) => ({ token, weight: this.weight(token.holders) }));
      const total = tokens.reduce((sum, t) => sum + t.weight, 0);
      const needed = tokens.length >= LONG_QUERY_TOKENS ? MIN_HITS_LONG_QUERY : 1;
      return { tokens, total, needed, phraseBit: 1 << q };
    });

    for (const candidate of this.candidates) {
      for (const { token, at } of candidate.hits) token.where = at;
      let best = -1;
      let bestIndex = 0;
      for (const plan of plans) {
        let held = 0;
        let weight = 0;
        let first = Infinity;
        for (const { token, weight: tokenWeight } of plan.tokens) {
          if (token.where === -1) continue;
          held++;
          weight += tokenWeight;
          if (token.where < first) first = token.where;
        }
        if (held < plan.needed) continue;
        const score = weight / plan.total + (candidate.phraseMask & plan.phraseBit ? PHRASE_BONUS : 0);
        if (score > best) {
          best = score;
          bestIndex = first;
        }
      }
      for (const { token } of candidate.hits) token.where = -1;
      if (best >= RECALL_MIN_SCORE) scored.push({ item: candidate.item, score: best, matchIndex: bestIndex });
    }

    scored.sort((a, b) => (b.score - a.score) || newestFirst(a.item, b.item));
    const kept = scored.slice(0, limit);
    kept.sort((a, b) => newestFirst(b.item, a.item));
    return { hits: kept, matched: scored.length };
  }

  /** Inverse document frequency, flat below one in `RARITY_CEILING`; a token nothing holds weighs as the rarest that one does. */
  private weight(holders: number): number {
    const share = Math.max(holders, 1) / Math.max(this.observed, 1);
    return Math.log(1 + 1 / Math.max(share, 1 / RARITY_CEILING));
  }
}
