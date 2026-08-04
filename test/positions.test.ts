import { describe, expect, it } from 'vitest';
import {
  type AnalyzedText,
  type Token,
  TokenStreamError,
  assertStreamValid,
  defineAnalyzer,
  formatTokens,
  positionsOf,
  renumber,
  termsOf,
  tokenize,
} from '../src/index.js';

const STOP = ['the', 'a', 'an', 'of'];

const plain = defineAnalyzer({ filters: [{ kind: 'lowercase' }] });
const stopping = defineAnalyzer({
  filters: [{ kind: 'lowercase' }, { kind: 'stop', words: STOP }],
});

/**
 * The four-line stopword filter everyone writes first. It produces exactly the
 * right terms and only the wrong positions, which is why it survives review.
 */
function naiveAnalyze(text: string, stop: ReadonlySet<string>): AnalyzedText {
  const tokens = tokenize(text, 'standard')
    .map((token) => ({ ...token, term: token.term.toLowerCase() }))
    .filter((token) => !stop.has(token.term));
  renumber(tokens);
  return { text, tokens, trailingGap: 0, width: tokens.length };
}

/** The fix that only remembers the most recent removal. Right for one stopword. */
function halfFixedAnalyze(text: string, stop: ReadonlySet<string>): AnalyzedText {
  const kept: Token[] = [];
  let lastRemoved: Token | undefined;
  for (const source of tokenize(text, 'standard')) {
    const token = { ...source, term: source.term.toLowerCase() };
    if (stop.has(token.term)) {
      lastRemoved = token;
      continue;
    }
    if (lastRemoved) {
      token.positionIncrement += lastRemoved.positionIncrement;
      lastRemoved = undefined;
    }
    kept.push(token);
  }
  renumber(kept);
  return { text, tokens: kept, trailingGap: 0, width: kept.length };
}

const at = (analyzed: AnalyzedText, term: string): Token => {
  const found = analyzed.tokens.find((token) => token.term === term);
  if (!found) throw new Error(`no token ${term} in\n${formatTokens(analyzed.tokens)}`);
  return found;
};

describe('tokenizer', () => {
  it('numbers positions consecutively from zero', () => {
    expect(positionsOf(plain.index('one two three')).map((t) => t.position)).toEqual([0, 1, 2]);
  });

  it('produces offsets that slice the original text back out', () => {
    const text = 'Quick,  brown fox!';
    for (const token of plain.index(text).tokens) {
      expect(text.slice(token.startOffset, token.endOffset).toLowerCase()).toBe(token.term);
    }
  });

  it('keeps an apostrophe inside a word but not around it', () => {
    expect(termsOf(plain.index("don't 'quoted'"))).toEqual(["don't", 'quoted']);
  });

  it('types an all-digit token as a number', () => {
    const tokens = plain.index('room 101').tokens;
    expect(tokens.map((t) => t.type)).toEqual(['word', 'number']);
  });

  it('the whitespace tokenizer keeps punctuation attached', () => {
    const ws = defineAnalyzer({ tokenizer: 'whitespace', filters: [] });
    expect(termsOf(ws.index('hello, world!'))).toEqual(['hello,', 'world!']);
  });

  it('does not carry regex state between calls', () => {
    expect(termsOf(plain.index('alpha beta'))).toEqual(['alpha', 'beta']);
    expect(termsOf(plain.index('alpha beta'))).toEqual(['alpha', 'beta']);
  });

  it('returns an empty stream for text with no word characters', () => {
    const analyzed = plain.index('--- ,,, ---');
    expect(analyzed.tokens).toEqual([]);
    expect(analyzed.width).toBe(0);
  });
});

describe('term normalisation leaves offsets alone', () => {
  it('lowercase does not move offsets', () => {
    const token = at(plain.index('HELLO World'), 'world');
    expect([token.startOffset, token.endOffset]).toEqual([6, 11]);
  });

  it('folding a term that changes length keeps the source span', () => {
    const folding = defineAnalyzer({ filters: [{ kind: 'lowercase' }, { kind: 'asciiFold' }] });
    const analyzed = folding.index('die straße');
    const token = at(analyzed, 'strasse');
    // The term grew from 6 characters to 7. The offsets still name the 6 in the input.
    expect(token.term.length).toBe(7);
    expect([token.startOffset, token.endOffset]).toEqual([4, 10]);
    expect(analyzed.text.slice(token.startOffset, token.endOffset)).toBe('straße');
  });

  it('folds combining marks without changing offsets', () => {
    const folding = defineAnalyzer({ filters: [{ kind: 'lowercase' }, { kind: 'asciiFold' }] });
    const token = at(folding.index('café au lait'), 'cafe');
    expect([token.startOffset, token.endOffset]).toEqual([0, 4]);
  });
});

describe('removal leaves the hole where the token was', () => {
  it('a single stopword leaves a gap of one', () => {
    expect(positionsOf(stopping.index('cat the dog'))).toEqual([
      { term: 'cat', position: 0, positionLength: 1 },
      { term: 'dog', position: 2, positionLength: 1 },
    ]);
  });

  it('two stopwords in a row leave a gap of two', () => {
    // This is the case the "remember the last removal" fix gets wrong.
    expect(at(stopping.index('cat the of dog'), 'dog').position).toBe(3);
  });

  it('three stopwords in a row leave a gap of three', () => {
    expect(at(stopping.index('cat the of a dog'), 'dog').position).toBe(4);
  });

  it('a leading stopword pushes the first token off position zero', () => {
    expect(at(stopping.index('the cat'), 'cat').position).toBe(1);
  });

  it('every surviving token keeps the position it had before filtering', () => {
    const text = 'a quick brown fox of the lazy dog';
    const unfiltered = plain.index(text);
    const filtered = stopping.index(text);
    for (const token of filtered.tokens) {
      expect(token.position).toBe(at(unfiltered, token.term).position);
    }
  });

  it('a trailing stopword is reported as a trailing gap, not as a position', () => {
    const analyzed = stopping.index('cat the');
    expect(positionsOf(analyzed)).toEqual([{ term: 'cat', position: 0, positionLength: 1 }]);
    expect(analyzed.trailingGap).toBe(1);
    expect(analyzed.width).toBe(2);
  });

  it('accumulates trailing gaps across several removed words', () => {
    expect(stopping.index('cat the of a').trailingGap).toBe(3);
  });

  it('a field of nothing but stopwords analyzes to no tokens at all', () => {
    const analyzed = stopping.index('the of a');
    expect(analyzed.tokens).toEqual([]);
    expect(analyzed.trailingGap).toBe(3);
  });

  it('minLength removal carries increments the same way', () => {
    const short = defineAnalyzer({ filters: [{ kind: 'minLength', min: 4 }] });
    expect(at(short.index('cat lion dog tiger'), 'tiger').position).toBe(3);
  });

  it('two removal filters compose without losing a position', () => {
    const both = defineAnalyzer({
      filters: [{ kind: 'lowercase' }, { kind: 'stop', words: STOP }, { kind: 'minLength', min: 4 }],
    });
    // "of" goes to the stop filter, "cat" to minLength, and both holes survive.
    expect(at(both.index('lions of cat tigers'), 'tigers').position).toBe(3);
  });
});

describe('the naive and half-fixed filters', () => {
  const stop = new Set(STOP);

  it('produce exactly the terms the correct filter produces', () => {
    const text = 'a quick brown fox of the lazy dog';
    expect(termsOf(naiveAnalyze(text, stop))).toEqual(termsOf(stopping.index(text)));
    expect(termsOf(halfFixedAnalyze(text, stop))).toEqual(termsOf(stopping.index(text)));
  });

  it('but the naive one closes every hole', () => {
    expect(at(naiveAnalyze('cat the dog', stop), 'dog').position).toBe(1);
    expect(at(stopping.index('cat the dog'), 'dog').position).toBe(2);
  });

  it('and the half-fixed one closes holes left by runs of stopwords', () => {
    expect(at(halfFixedAnalyze('cat the dog', stop), 'dog').position).toBe(2);
    expect(at(halfFixedAnalyze('cat the of dog', stop), 'dog').position).toBe(2);
    expect(at(stopping.index('cat the of dog'), 'dog').position).toBe(3);
  });

  it('and neither records the trailing gap', () => {
    expect(naiveAnalyze('cat the', stop).trailingGap).toBe(0);
    expect(stopping.index('cat the').trailingGap).toBe(1);
  });
});

describe('synonyms are alternates, not replacements', () => {
  const contracting = defineAnalyzer({
    filters: [
      { kind: 'lowercase' },
      {
        kind: 'synonym',
        side: 'index',
        rules: [
          { match: ['new', 'york'], emit: ['nyc'] },
          { match: ['new', 'york', 'city'], emit: ['nyc'] },
          { match: ['quick'], emit: ['fast'] },
        ],
      },
    ],
  });

  it('keeps the original token and adds the alternate at the same position', () => {
    const analyzed = contracting.index('the quick fox');
    expect(positionsOf(analyzed)).toEqual([
      { term: 'the', position: 0, positionLength: 1 },
      { term: 'quick', position: 1, positionLength: 1 },
      { term: 'fast', position: 1, positionLength: 1 },
      { term: 'fox', position: 2, positionLength: 1 },
    ]);
  });

  it('gives the alternate an increment of zero', () => {
    expect(at(contracting.index('the quick fox'), 'fast').positionIncrement).toBe(0);
  });

  it('does not move the token that follows an alternate', () => {
    const withSynonym = at(contracting.index('the quick fox'), 'fox').position;
    const without = at(plain.index('the quick fox'), 'fox').position;
    expect(withSynonym).toBe(without);
  });

  it('a contraction spans every position it consumed', () => {
    const token = at(contracting.index('the new york bridge'), 'nyc');
    expect(token.position).toBe(1);
    expect(token.positionLength).toBe(2);
    expect(token.positionIncrement).toBe(0);
  });

  it('a contraction takes the offsets of the whole source phrase', () => {
    const analyzed = contracting.index('the new york bridge');
    const token = at(analyzed, 'nyc');
    expect(analyzed.text.slice(token.startOffset, token.endOffset)).toBe('new york');
  });

  it('prefers the longest rule that matches a span', () => {
    const analyzed = contracting.index('new york city hall');
    expect(at(analyzed, 'nyc').positionLength).toBe(3);
    expect(at(analyzed, 'hall').position).toBe(3);
  });

  it('refuses to match a multi-term rule across a stopword hole', () => {
    const withStop = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        { kind: 'stop', words: ['of'] },
        { kind: 'synonym', side: 'index', rules: [{ match: ['new', 'york'], emit: ['nyc'] }] },
      ],
    });
    // "new of york" is not "new york"; array adjacency would have said it was.
    expect(termsOf(withStop.index('new of york'))).toEqual(['new', 'york']);
  });

  it('does not feed its own output back into another rule', () => {
    const chaining = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        {
          kind: 'synonym',
          side: 'index',
          rules: [
            { match: ['a'], emit: ['b'] },
            { match: ['b'], emit: ['c'] },
          ],
        },
      ],
    });
    expect(termsOf(chaining.index('a'))).toEqual(['a', 'b']);
  });

  it('fires at most one rule per span', () => {
    const analyzed = contracting.index('new york');
    expect(termsOf(analyzed)).toEqual(['new', 'nyc', 'york']);
  });

  it('leaves an unmatched stream untouched', () => {
    expect(positionsOf(contracting.index('slow ox'))).toEqual(positionsOf(plain.index('slow ox')));
  });
});

describe('a one-to-many synonym widens the span it sits on', () => {
  const expanding = defineAnalyzer({
    filters: [
      { kind: 'lowercase' },
      { kind: 'synonym', side: 'query', rules: [{ match: ['nyc'], emit: ['new', 'york'] }] },
    ],
  });

  it('gives the source token a positionLength covering the expansion', () => {
    expect(at(expanding.query('nyc bridge'), 'nyc').positionLength).toBe(2);
  });

  it('lays the expansion out as one alternate followed by ordinary tokens', () => {
    expect(positionsOf(expanding.query('nyc bridge'))).toEqual([
      { term: 'nyc', position: 0, positionLength: 2 },
      { term: 'new', position: 0, positionLength: 1 },
      { term: 'york', position: 1, positionLength: 1 },
      { term: 'bridge', position: 2, positionLength: 1 },
    ]);
  });

  it('shifts what follows so both readings end on the same position', () => {
    const analyzed = expanding.query('nyc bridge');
    const nyc = at(analyzed, 'nyc');
    const york = at(analyzed, 'york');
    expect(nyc.position + nyc.positionLength).toBe(york.position + york.positionLength);
  });

  it('gives every expanded token the offsets of the word it replaced', () => {
    const analyzed = expanding.query('nyc bridge');
    for (const term of ['new', 'york']) {
      const token = at(analyzed, term);
      expect(analyzed.text.slice(token.startOffset, token.endOffset)).toBe('nyc');
    }
  });
});

describe('shingles', () => {
  const shingling = defineAnalyzer({
    filters: [{ kind: 'lowercase' }, { kind: 'stop', words: STOP }, { kind: 'shingle', size: 2 }],
  });

  it('emits each shingle as an alternate of its first word', () => {
    const token = at(shingling.index('brown fox'), 'brown fox');
    expect(token.positionIncrement).toBe(0);
    expect(token.position).toBe(0);
    expect(token.positionLength).toBe(2);
  });

  it('does not invent a bigram across a removed word', () => {
    // "cat the dog" must not index "cat dog": the text never said that.
    expect(termsOf(shingling.index('cat the dog fox'))).toEqual([
      'cat',
      'dog',
      'dog fox',
      'fox',
    ]);
  });

  it('spans the hole when a filler token is configured', () => {
    const filled = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        { kind: 'stop', words: STOP },
        { kind: 'shingle', size: 2, filler: '_' },
      ],
    });
    const token = at(filled.index('cat the dog'), 'cat _ dog');
    expect(token.positionLength).toBe(3);
  });

  it('builds trigrams when asked', () => {
    const three = defineAnalyzer({ filters: [{ kind: 'shingle', size: 3 }] });
    expect(termsOf(three.index('a b c d'))).toEqual(['a', 'a b c', 'b', 'b c d', 'c', 'd']);
  });

  it('emits nothing extra when the field is shorter than the shingle', () => {
    expect(termsOf(shingling.index('lonely'))).toEqual(['lonely']);
  });

  it('takes offsets spanning the words it joined', () => {
    const analyzed = shingling.index('brown fox');
    const token = at(analyzed, 'brown fox');
    expect(analyzed.text.slice(token.startOffset, token.endOffset)).toBe('brown fox');
  });
});

describe('stream invariants', () => {
  const base = (): Token => ({
    term: 'x',
    startOffset: 0,
    endOffset: 1,
    positionIncrement: 1,
    positionLength: 1,
    position: 0,
    type: 'word',
  });

  it('rejects an alternate with nothing before it', () => {
    expect(() => assertStreamValid([{ ...base(), positionIncrement: 0 }], 'x')).toThrow(
      TokenStreamError,
    );
  });

  it('rejects a negative increment', () => {
    expect(() => assertStreamValid([{ ...base(), positionIncrement: -1 }], 'x')).toThrow(
      /non-negative integer/,
    );
  });

  it('rejects a zero positionLength', () => {
    expect(() => assertStreamValid([{ ...base(), positionLength: 0 }], 'x')).toThrow(/at least 1/);
  });

  it('rejects an empty term', () => {
    expect(() => assertStreamValid([{ ...base(), term: '' }], 'x')).toThrow(/empty term/);
  });

  it('rejects offsets past the end of the text', () => {
    expect(() => assertStreamValid([{ ...base(), endOffset: 9 }], 'x')).toThrow(/inside the/);
  });

  it('rejects offsets that move backwards as positions advance', () => {
    const first = { ...base(), startOffset: 4, endOffset: 5 };
    const second = { ...base(), startOffset: 0, endOffset: 1, position: 1 };
    expect(() => assertStreamValid([first, second], 'abcdef')).toThrow(/backwards/);
  });

  it('accepts a well-formed stream', () => {
    expect(() => assertStreamValid(plain.index('a b c').tokens, 'a b c')).not.toThrow();
  });

  it('refuses a non-string field value', () => {
    expect(() => plain.index(7 as unknown as string)).toThrow(TokenStreamError);
    expect(() => plain.query(null as unknown as string)).toThrow(/instead of a string/);
  });
});
