/**
 * The token model and the position arithmetic every filter has to respect.
 *
 * `positionIncrement` is the authoritative field and `position` is recomputed from
 * it by `renumber()` after every filter. Storing absolute positions directly would
 * let any filter that inserts or removes a token leave the rest of the stream
 * stale, and a stale position is invisible to every test that inspects terms.
 */

/** Thrown for a pipeline that cannot be built. Always at `defineAnalyzer` time. */
export class AnalyzerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AnalyzerConfigError';
  }
}

/** Thrown for bad input, or for a stream that violated an invariant mid-pipeline. */
export class TokenStreamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenStreamError';
  }
}

export type TokenType = 'word' | 'number' | 'synonym' | 'shingle';

export interface Token {
  term: string;
  /**
   * Offsets index the *original* input text, never the filtered term. A folding
   * filter turns `straße` into `strasse` and changes the term's length; if offsets
   * tracked the term, every highlight after it would drift by one character.
   */
  startOffset: number;
  endOffset: number;
  /**
   * 1 for a token that takes the next position, 0 for an alternate that shares the
   * previous token's position, and >1 when tokens were removed and their slots
   * have to stay empty.
   */
  positionIncrement: number;
  /** How many positions this token spans. >1 for contractions and shingles. */
  positionLength: number;
  /** Derived from the increments by `renumber`. A filter must never assign it. */
  position: number;
  type: TokenType;
}

export interface AnalyzedText {
  readonly text: string;
  readonly tokens: readonly Token[];
  /**
   * Positions consumed by tokens removed *after* the last surviving token. No
   * survivor is left to carry that increment, so it is reported rather than
   * silently discarded.
   */
  readonly trailingGap: number;
  /** Total positions the field occupies, including holes and the trailing gap. */
  readonly width: number;
}

export type TokenizerKind = 'standard' | 'whitespace';

const STANDARD_PATTERN = "[\\p{L}\\p{N}]+(?:['’][\\p{L}\\p{N}]+)*";
const WHITESPACE_PATTERN = '\\S+';
const ALL_DIGITS = /^\p{N}+$/u;

export function tokenize(text: string, kind: TokenizerKind): Token[] {
  // A fresh RegExp per call: a module-level /g/ regex carries `lastIndex` between
  // calls, so the second document analyzed would start scanning mid-string.
  const re = new RegExp(kind === 'standard' ? STANDARD_PATTERN : WHITESPACE_PATTERN, 'gu');
  const out: Token[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const raw = match[0];
    if (raw === undefined || raw.length === 0) {
      re.lastIndex += 1;
      continue;
    }
    out.push({
      term: raw,
      startOffset: match.index,
      endOffset: match.index + raw.length,
      positionIncrement: 1,
      positionLength: 1,
      position: 0,
      type: ALL_DIGITS.test(raw) ? 'number' : 'word',
    });
  }
  renumber(out);
  return out;
}

/** Recompute `position` from the increments. Cheap, and run after every filter. */
export function renumber(tokens: Token[]): void {
  // The cursor starts at -1 so a leading increment of 1 lands on position 0, and a
  // leading increment of 2 (one word removed at the front) lands on position 1.
  let cursor = -1;
  for (const token of tokens) {
    cursor += token.positionIncrement;
    token.position = cursor;
  }
}

export function endPosition(token: Token): number {
  return token.position + token.positionLength;
}

/**
 * Remove tokens while leaving every survivor on the exact position it already had.
 *
 * The naive version is `tokens.filter(t => !drop(t))`, and it is where this whole
 * class of bug comes from: dropping `the` from `cat the dog` leaves `cat` at 0 and
 * `dog` at 1, so a phrase query for `"cat dog"` starts matching a document that
 * never contained that phrase. Nothing about the term list changes, so no test
 * written against terms notices.
 *
 * The half-fixed version moves the removed token's increment onto the next
 * survivor but reads it from the most recent removal only. That is right for one
 * stopword and wrong for two in a row: `the of cat` puts `cat` on position 1
 * instead of 2. `carried` therefore accumulates across a run of removals, and
 * because increments telescope, adding the accumulated total to the next survivor
 * leaves every absolute position downstream identical to the unfiltered stream.
 *
 * Alternates fall out for free. An alternate has increment 0, so removing one
 * carries 0 and disturbs nothing, while removing the anchor of a position hands
 * its increment to the first surviving alternate, which correctly becomes the new
 * anchor for that position.
 */
export function dropTokens(
  tokens: readonly Token[],
  shouldDrop: (token: Token) => boolean,
): { kept: Token[]; trailingGap: number } {
  const kept: Token[] = [];
  let carried = 0;
  for (const token of tokens) {
    if (shouldDrop(token)) {
      carried += token.positionIncrement;
      continue;
    }
    token.positionIncrement += carried;
    carried = 0;
    kept.push(token);
  }
  return { kept, trailingGap: carried };
}

/**
 * Every distinct path through the position graph, in stream order.
 *
 * A stream carrying synonyms is not a list, it is a lattice: `nyc` may sit on
 * position 0 spanning two positions while `new` and `york` occupy 0 and 1. A
 * phrase query has to consider both readings, and comparing flat term lists picks
 * one of them without saying so.
 *
 * Successors of a token are the tokens at the *smallest* position at or after its
 * end position, which is what makes a stopword hole traversable: `cat` ends at 1,
 * nothing sits on 1, and `dog` on 2 is still the next step. The size of that gap
 * is recovered by the caller from the positions themselves.
 */
export function enumeratePaths(tokens: readonly Token[], maxPaths: number): Token[][] {
  if (tokens.length === 0) return [];

  const byPosition = new Map<number, Token[]>();
  for (const token of tokens) {
    const bucket = byPosition.get(token.position);
    if (bucket) bucket.push(token);
    else byPosition.set(token.position, [token]);
  }
  const positions = [...byPosition.keys()].sort((a, b) => a - b);

  const firstAtOrAfter = (atLeast: number): readonly Token[] => {
    for (const position of positions) {
      if (position >= atLeast) return byPosition.get(position) ?? [];
    }
    return [];
  };

  const paths: Token[][] = [];
  const chain: Token[] = [];

  const walk = (): void => {
    const last = chain[chain.length - 1];
    if (last === undefined) return;
    const successors = firstAtOrAfter(endPosition(last));
    if (successors.length === 0) {
      paths.push([...chain]);
      if (paths.length > maxPaths) {
        throw new TokenStreamError(
          `This token stream expands into more than ${maxPaths} distinct paths through its position graph, which ` +
            `usually means overlapping multi-term synonym rules are multiplying against each other. Enumerating them ` +
            `all takes time exponential in the length of the text, so this module stops instead of hanging. Reduce ` +
            `the number of rules that can fire on the same span, or raise maxPaths once you have measured that the ` +
            `cost is acceptable for your inputs.`,
        );
      }
      return;
    }
    for (const successor of successors) {
      chain.push(successor);
      walk();
      chain.pop();
    }
  };

  const startPosition = positions[0];
  if (startPosition === undefined) return [];
  for (const start of byPosition.get(startPosition) ?? []) {
    chain.push(start);
    walk();
    chain.pop();
  }
  return paths;
}

/**
 * Check the invariants this module claims to maintain, on its own output.
 *
 * Every filter is meant to preserve these, so a violation is a bug in this package
 * rather than in the caller's configuration. Far better caught by a test than by a
 * phrase query that quietly stops matching in production.
 */
export function assertStreamValid(tokens: readonly Token[], text: string): void {
  let previousAnchorStart = -1;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined) continue;
    const where = `Token ${i} (${JSON.stringify(token.term)})`;

    if (token.term.length === 0) {
      throw new TokenStreamError(
        `${where} has an empty term. An empty term matches nothing and still consumes a position, so it shifts every ` +
          `token after it while staying invisible in the term list. A filter that wants to erase a token has to ` +
          `remove it through dropTokens so the position accounting stays correct.`,
      );
    }
    if (!Number.isInteger(token.positionIncrement) || token.positionIncrement < 0) {
      throw new TokenStreamError(
        `${where} has positionIncrement ${token.positionIncrement}, which must be a non-negative integer. Positions ` +
          `are accumulated from increments, so a negative or fractional increment produces positions no phrase query ` +
          `can interpret.`,
      );
    }
    if (i === 0 && token.positionIncrement === 0) {
      throw new TokenStreamError(
        `${where} is first in the stream and has positionIncrement 0, which declares it an alternate of the token ` +
          `before it. There is no token before it. Give the first token of a position an increment of at least 1 and ` +
          `attach its alternates after it.`,
      );
    }
    if (!Number.isInteger(token.positionLength) || token.positionLength < 1) {
      throw new TokenStreamError(
        `${where} has positionLength ${token.positionLength}, which must be an integer of at least 1. A token always ` +
          `covers the position it sits on, and a span of zero would let a phrase query step over it without ` +
          `consuming anything.`,
      );
    }
    if (
      !Number.isInteger(token.startOffset) ||
      !Number.isInteger(token.endOffset) ||
      token.startOffset < 0 ||
      token.endOffset < token.startOffset ||
      token.endOffset > text.length
    ) {
      throw new TokenStreamError(
        `${where} has offsets [${token.startOffset}, ${token.endOffset}) which do not name a range inside the ` +
          `${text.length}-character input. Offsets exist so callers can highlight the source text, and an ` +
          `out-of-range pair either throws or highlights the wrong words. A filter that rewrites a term must copy ` +
          `the offsets of the token it came from rather than recompute them from the new term.`,
      );
    }
    if (token.positionIncrement > 0) {
      if (token.startOffset < previousAnchorStart) {
        throw new TokenStreamError(
          `${where} starts at offset ${token.startOffset}, before the previous token on this or an earlier position ` +
            `started (${previousAnchorStart}). Offsets must not move backwards as positions advance, because ` +
            `consumers assume the two orders agree when mapping a matched position range back onto the source text.`,
        );
      }
      previousAnchorStart = token.startOffset;
    }
  }
}

/** A readable dump of a stream. Useful in test failures and when comparing sides. */
export function formatTokens(tokens: readonly Token[]): string {
  const rows = tokens.map((token) => {
    const pos = String(token.position).padEnd(5);
    const incr = String(token.positionIncrement).padEnd(6);
    const len = String(token.positionLength).padEnd(5);
    const offsets = `[${token.startOffset},${token.endOffset})`.padEnd(13);
    return `${pos}${incr}${len}${token.term.padEnd(21)}${offsets}${token.type}`;
  });
  return ['pos  incr  len  term                 offsets      type', ...rows].join('\n');
}

/** The terms of a stream, in stream order. Deliberately loses every position. */
export function termsOf(analyzed: AnalyzedText): string[] {
  return analyzed.tokens.map((token) => token.term);
}

/** Term and position together, which is what a phrase query actually compares. */
export function positionsOf(
  analyzed: AnalyzedText,
): Array<{ term: string; position: number; positionLength: number }> {
  return analyzed.tokens.map((token) => ({
    term: token.term,
    position: token.position,
    positionLength: token.positionLength,
  }));
}

export function sealStream(text: string, tokens: Token[], trailingGap: number): AnalyzedText {
  renumber(tokens);
  assertStreamValid(tokens, text);
  let end = 0;
  for (const token of tokens) end = Math.max(end, endPosition(token));
  return Object.freeze({
    text,
    tokens: Object.freeze(tokens.map((token) => Object.freeze({ ...token }))),
    trailingGap,
    width: end + trailingGap,
  });
}
