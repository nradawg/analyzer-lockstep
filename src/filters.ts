import {
  type Token,
  type TokenType,
  dropTokens,
  endPosition,
  renumber,
} from './tokens.js';

/**
 * A filter transforms a stream in place and returns the new one. `trailingGap`
 * travels with the tokens because removing the last token of a field produces a
 * gap that no surviving token can carry.
 */
export interface Stream {
  tokens: Token[];
  trailingGap: number;
}

export type Filter = (stream: Stream) => Stream;

export interface SynonymRule {
  readonly match: readonly string[];
  readonly emit: readonly string[];
}

/** How a filter can move positions. `defineAnalyzer` enforces rules per category. */
export type PositionEffect = 'none' | 'holes' | 'alternates';

// ---------------------------------------------------------------------------
// Term-normalising filters. These never touch positions or offsets.
// ---------------------------------------------------------------------------

export function lowercaseFilter(): Filter {
  return (stream) => {
    for (const token of stream.tokens) {
      // Offsets are deliberately untouched. `'İ'.toLowerCase()` is two code units,
      // so term length is not a proxy for the length of the source span.
      token.term = token.term.toLowerCase();
    }
    return stream;
  };
}

const FOLD_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['ß', 'ss'],
  ['æ', 'ae'],
  ['Æ', 'AE'],
  ['œ', 'oe'],
  ['Œ', 'OE'],
  ['ø', 'o'],
  ['Ø', 'O'],
  ['đ', 'd'],
  ['Đ', 'D'],
  ['ł', 'l'],
  ['Ł', 'L'],
  ['þ', 'th'],
  ['Þ', 'TH'],
  ['ð', 'd'],
  ['Ð', 'D'],
];

/** Strip combining marks, then expand the letters that have no decomposition. */
export function fold(term: string): string {
  let out = term.normalize('NFD').replace(/\p{M}+/gu, '');
  for (const pair of FOLD_PAIRS) out = out.split(pair[0]).join(pair[1]);
  return out;
}

export function asciiFoldFilter(): Filter {
  return (stream) => {
    for (const token of stream.tokens) token.term = fold(token.term);
    return stream;
  };
}

// ---------------------------------------------------------------------------
// Removing filters. These leave holes, which is the entire point.
// ---------------------------------------------------------------------------

export function stopFilter(words: ReadonlySet<string>): Filter {
  return (stream) => {
    const { kept, trailingGap } = dropTokens(stream.tokens, (token) => words.has(token.term));
    return { tokens: kept, trailingGap: stream.trailingGap + trailingGap };
  };
}

export function minLengthFilter(min: number): Filter {
  return (stream) => {
    const { kept, trailingGap } = dropTokens(stream.tokens, (token) => token.term.length < min);
    return { tokens: kept, trailingGap: stream.trailingGap + trailingGap };
  };
}

// ---------------------------------------------------------------------------
// Synonyms. Alternates, not replacements.
// ---------------------------------------------------------------------------

function makeAlternate(
  term: string,
  first: Token,
  last: Token,
  positionIncrement: number,
  positionLength: number,
  type: TokenType,
): Token {
  return {
    term,
    // Offsets span the source words the rule consumed, so highlighting a synonym
    // hit underlines the text that was actually there rather than the injected term.
    startOffset: first.startOffset,
    endOffset: last.endOffset,
    positionIncrement,
    positionLength,
    position: 0,
    type,
  };
}

/**
 * The index in `tokens` of the last token sitting on `position`. New alternates go
 * after it so they inherit that position through an increment of 0, and so any
 * alternate that already exists there is not split away from its anchor.
 */
function lastIndexAtPosition(tokens: readonly Token[], position: number): number {
  let found = -1;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token !== undefined && token.position === position) found = i;
  }
  return found;
}

/**
 * Try to match `match` starting at the anchor at `startIndex`, returning the
 * indexes of the anchors it consumed.
 *
 * Adjacency is checked against positions rather than array order, so a rule for
 * `new york` refuses to fire on `new <removed stopword> york`. Array order would
 * accept it, which is how a stopword filter upstream turns a synonym table into a
 * source of matches nobody wrote.
 */
function matchSpan(
  tokens: readonly Token[],
  startIndex: number,
  match: readonly string[],
): number[] | undefined {
  const first = tokens[startIndex];
  if (first === undefined || first.term !== match[0]) return undefined;

  const anchorIndexes = [startIndex];
  let previous = first;
  for (let k = 1; k < match.length; k++) {
    let j = (anchorIndexes[anchorIndexes.length - 1] ?? startIndex) + 1;
    while (j < tokens.length && (tokens[j]?.positionIncrement ?? 1) === 0) j++;
    const next = tokens[j];
    if (next === undefined) return undefined;
    if (next.position !== endPosition(previous)) return undefined;
    if (next.term !== match[k]) return undefined;
    anchorIndexes.push(j);
    previous = next;
  }
  return anchorIndexes;
}

export function synonymFilter(rules: readonly SynonymRule[]): Filter {
  // Longest match first, so `new york city -> nyc` beats `new york -> ny` on the
  // same span. Rules with identical `match` arrays are rejected at config time,
  // so this ordering is total and the result does not depend on Map iteration.
  const byFirstTerm = new Map<string, SynonymRule[]>();
  for (const rule of rules) {
    const head = rule.match[0];
    if (head === undefined) continue;
    const bucket = byFirstTerm.get(head);
    if (bucket) bucket.push(rule);
    else byFirstTerm.set(head, [rule]);
  }
  for (const bucket of byFirstTerm.values()) {
    bucket.sort((a, b) => b.match.length - a.match.length);
  }

  return (stream) => {
    const tokens = stream.tokens;
    let i = 0;
    while (i < tokens.length) {
      renumber(tokens);
      const anchor = tokens[i];
      if (anchor === undefined) break;

      // Alternates are never match sources, and neither is a token this filter
      // produced. Allowing either would let rules chain, and then the answer would
      // depend on which rule happened to fire first.
      if (anchor.positionIncrement === 0 || anchor.type === 'synonym') {
        i++;
        continue;
      }

      let firedIndexes: number[] | undefined;
      let firedRule: SynonymRule | undefined;
      for (const rule of byFirstTerm.get(anchor.term) ?? []) {
        const span = matchSpan(tokens, i, rule.match);
        if (span) {
          firedIndexes = span;
          firedRule = rule;
          break;
        }
      }
      if (!firedIndexes || !firedRule) {
        i++;
        continue;
      }

      const lastAnchorIndex = firedIndexes[firedIndexes.length - 1] ?? i;
      const lastAnchor = tokens[lastAnchorIndex];
      if (lastAnchor === undefined) {
        i++;
        continue;
      }
      const spanWidth = endPosition(lastAnchor) - anchor.position;
      const emit = firedRule.emit;
      const insertAt = lastIndexAtPosition(tokens, anchor.position) + 1;
      const injected: Token[] = [];

      if (emit.length === 1) {
        const term = emit[0];
        if (term !== undefined) {
          // One output term covering however many input positions were consumed.
          // positionLength carries that width, so a phrase query stepping through
          // the alternate lands after `york` and not on top of it.
          injected.push(makeAlternate(term, anchor, lastAnchor, 0, spanWidth, 'synonym'));
        }
      } else {
        // A one-term source expanding into several. The source token now spans the
        // whole expansion so the two readings end at the same position, and the
        // injected terms advance the cursor themselves, which shifts everything
        // after the expansion without touching their increments.
        anchor.positionLength = emit.length;
        for (let k = 0; k < emit.length; k++) {
          const term = emit[k];
          if (term === undefined) continue;
          injected.push(makeAlternate(term, anchor, lastAnchor, k === 0 ? 0 : 1, 1, 'synonym'));
        }
      }

      tokens.splice(insertAt, 0, ...injected);
      renumber(tokens);
      // Resume after the last anchor the rule consumed, by identity: the splice
      // above moved it. At most one rule fires per span, which keeps the output a
      // function of the rule table rather than of the scan order.
      i = tokens.indexOf(lastAnchor) + 1;
    }
    renumber(tokens);
    return stream;
  };
}

// ---------------------------------------------------------------------------
// Shingles.
// ---------------------------------------------------------------------------

export function shingleFilter(size: number, filler: string | undefined): Filter {
  return (stream) => {
    renumber(stream.tokens);
    const anchors = stream.tokens.filter((token) => token.positionIncrement > 0);
    const pending = new Map<number, Token[]>();

    for (let a = 0; a + size - 1 < anchors.length; a++) {
      const first = anchors[a];
      if (first === undefined) continue;
      const parts: string[] = [];
      let previous: Token | undefined;
      let usable = true;

      for (let k = 0; k < size; k++) {
        const current = anchors[a + k];
        if (current === undefined) {
          usable = false;
          break;
        }
        if (previous !== undefined) {
          const gap = current.position - endPosition(previous);
          if (gap > 0) {
            // A hole means a token was removed between these two words. Gluing
            // them into one shingle would invent a bigram the text never had:
            // `cat the dog` would index `cat dog` and then match a phrase query
            // for it. Without a filler token this shingle is simply not emitted.
            if (filler === undefined) {
              usable = false;
              break;
            }
            for (let g = 0; g < gap; g++) parts.push(filler);
          }
        }
        parts.push(current.term);
        previous = current;
      }
      if (!usable || previous === undefined) continue;

      const shingle = makeAlternate(
        parts.join(' '),
        first,
        previous,
        0,
        endPosition(previous) - first.position,
        'shingle',
      );
      const bucket = pending.get(first.position);
      if (bucket) bucket.push(shingle);
      else pending.set(first.position, [shingle]);
    }

    if (pending.size === 0) return stream;

    const out: Token[] = [];
    for (let i = 0; i < stream.tokens.length; i++) {
      const token = stream.tokens[i];
      if (token === undefined) continue;
      out.push(token);
      const next = stream.tokens[i + 1];
      if (next === undefined || next.position !== token.position) {
        for (const shingle of pending.get(token.position) ?? []) out.push(shingle);
      }
    }
    stream.tokens = out;
    renumber(stream.tokens);
    return stream;
  };
}
