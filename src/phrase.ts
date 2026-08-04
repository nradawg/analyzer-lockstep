import {
  type AnalyzedText,
  type Token,
  TokenStreamError,
  endPosition,
  enumeratePaths,
} from './tokens.js';

export interface PhraseMatchOptions {
  /**
   * Total position slack allowed across the whole phrase, measured as the sum of
   * the absolute differences between the gaps the query expects and the gaps the
   * document has. 0 means the document has to reproduce the query's spacing
   * exactly, holes included.
   */
  slop?: number;
  /** Cap on distinct readings of the query's position graph. */
  maxPaths?: number;
}

export interface PhraseHit {
  readonly startOffset: number;
  readonly endOffset: number;
  readonly startPosition: number;
  readonly endPosition: number;
  /** How much slack this particular hit consumed. 0 is an exact phrase. */
  readonly slop: number;
  readonly terms: readonly string[];
}

/**
 * Find every place `query` occurs as a phrase in `doc`.
 *
 * This exists because it is the only assertion that can tell a correct analyzer
 * from a broken one. A term-set comparison passes for both: the naive stopword
 * filter produces exactly the right terms and only the wrong positions, and every
 * test written against `terms.sort()` stays green while `"cat dog"` starts
 * matching a document that reads `cat the dog`.
 *
 * Gaps are measured from each token's *end* position rather than its start, on
 * both sides. That is what makes a contraction (`new york` indexed also as `nyc`
 * spanning two positions) and an expansion (`nyc` queried also as `new york`,
 * with `nyc` widened to span two) line up with each other instead of colliding.
 */
export function phraseMatch(
  doc: AnalyzedText,
  query: AnalyzedText,
  options: PhraseMatchOptions = {},
): PhraseHit[] {
  const slop = options.slop ?? 0;
  const maxPaths = options.maxPaths ?? 64;

  if (!Number.isInteger(slop) || slop < 0) {
    throw new TokenStreamError(
      `slop is ${slop}, which must be a non-negative integer. Slop counts positions of ` +
        `slack, so a fractional or negative budget has no reading that would let this ` +
        `function decide whether a candidate is within it.`,
    );
  }
  if (!Number.isInteger(maxPaths) || maxPaths < 1) {
    throw new TokenStreamError(
      `maxPaths is ${maxPaths}, which must be a positive integer. It bounds how many readings ` +
        `of an ambiguous query this function will try before giving up.`,
    );
  }
  if (query.tokens.length === 0) {
    throw new TokenStreamError(
      `The query text ${JSON.stringify(query.text)} analyzed to zero tokens, usually because ` +
        `every word in it is a stop word. Matching an empty phrase against a document could ` +
        `defensibly return every position or none of them, and the two answers differ by the ` +
        `whole corpus, so this module will not choose one. Detect the empty analysis at the ` +
        `call site and decide there whether to skip the clause or fail the search.`,
    );
  }
  if (doc.tokens.length === 0) return [];

  const byTerm = new Map<string, Token[]>();
  for (const token of doc.tokens) {
    const bucket = byTerm.get(token.term);
    if (bucket) bucket.push(token);
    else byTerm.set(token.term, [token]);
  }

  const hits = new Map<string, PhraseHit>();

  for (const path of enumeratePaths(query.tokens, maxPaths)) {
    // The spacing this reading of the query asks for. Step 0 has no predecessor.
    const expected: number[] = path.map((token, i) => {
      const previous = path[i - 1];
      return previous === undefined ? 0 : token.position - endPosition(previous);
    });

    const walk = (step: number, previous: Token, cost: number, chain: Token[]): void => {
      if (step === path.length) {
        const first = chain[0];
        const last = chain[chain.length - 1];
        if (first === undefined || last === undefined) return;
        const hit: PhraseHit = {
          startOffset: first.startOffset,
          endOffset: last.endOffset,
          startPosition: first.position,
          endPosition: endPosition(last),
          slop: cost,
          terms: chain.map((token) => token.term),
        };
        const key = `${hit.startOffset}:${hit.endOffset}`;
        const existing = hits.get(key);
        // Keep the cheapest reading of the same span. Two query paths can land on
        // the same text, and reporting the loose one would overstate the distance.
        if (existing === undefined || hit.slop < existing.slop) hits.set(key, hit);
        return;
      }
      const wanted = path[step];
      if (wanted === undefined) return;
      for (const candidate of byTerm.get(wanted.term) ?? []) {
        const gap = candidate.position - endPosition(previous);
        // Negative gap means the candidate starts inside or before the token
        // already matched. Allowing it would let a phrase match its own words out
        // of order, which is a different query than the one that was asked.
        if (gap < 0) continue;
        const penalty = Math.abs(gap - (expected[step] ?? 0));
        if (cost + penalty > slop) continue;
        chain.push(candidate);
        walk(step + 1, candidate, cost + penalty, chain);
        chain.pop();
      }
    };

    const head = path[0];
    if (head === undefined) continue;
    for (const start of byTerm.get(head.term) ?? []) {
      walk(1, start, 0, [start]);
    }
  }

  return [...hits.values()].sort(
    (a, b) => a.startOffset - b.startOffset || a.endOffset - b.endOffset || a.slop - b.slop,
  );
}

/** True when the phrase occurs at least once. */
export function phraseMatches(
  doc: AnalyzedText,
  query: AnalyzedText,
  options: PhraseMatchOptions = {},
): boolean {
  return phraseMatch(doc, query, options).length > 0;
}
