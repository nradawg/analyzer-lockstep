import { describe, expect, it } from 'vitest';
import {
  type AnalyzedText,
  TokenStreamError,
  defineAnalyzer,
  explainLockstep,
  phraseMatch,
  phraseMatches,
  renumber,
  tokenize,
} from '../src/index.js';

const STOP = ['the', 'a', 'an', 'of'];
const STOP_SET = new Set(STOP);

const analyzer = defineAnalyzer({
  filters: [{ kind: 'lowercase' }, { kind: 'stop', words: STOP }],
});

/** The same analyzer with the four-line stopword filter. Same terms, no holes. */
function naive(text: string): AnalyzedText {
  const tokens = tokenize(text, 'standard')
    .map((token) => ({ ...token, term: token.term.toLowerCase() }))
    .filter((token) => !STOP_SET.has(token.term));
  renumber(tokens);
  return { text, tokens, trailingGap: 0, width: tokens.length };
}

describe('a phrase does not match across a hole', () => {
  const doc = analyzer.index('the quick cat the dog barked');

  it('matches a phrase that is really adjacent', () => {
    expect(phraseMatches(doc, analyzer.query('dog barked'))).toBe(true);
  });

  it('does not match two words separated by a removed one', () => {
    expect(phraseMatches(doc, analyzer.query('cat dog'))).toBe(false);
  });

  it('matches when the query names the removed word too', () => {
    expect(phraseMatches(doc, analyzer.query('cat the dog'))).toBe(true);
  });

  it('matches any stopword in that slot, because only the hole was recorded', () => {
    // The index does not remember which stopword was there, only that one was.
    expect(phraseMatches(doc, analyzer.query('cat a dog'))).toBe(true);
  });

  it('needs one unit of slop to close the hole', () => {
    expect(phraseMatches(doc, analyzer.query('cat dog'), { slop: 1 })).toBe(true);
  });

  it('reports the slop the hit actually used', () => {
    const hits = phraseMatch(doc, analyzer.query('cat dog'), { slop: 3 });
    expect(hits.map((hit) => hit.slop)).toEqual([1]);
  });
});

describe('the naive filter fails exactly these assertions', () => {
  const text = 'the quick cat the dog barked';

  it('agrees with the correct analyzer on every term', () => {
    expect(naive(text).tokens.map((t) => t.term)).toEqual(
      analyzer.index(text).tokens.map((t) => t.term),
    );
  });

  it('and still matches a phrase the document never contained', () => {
    // "cat dog" is not in "cat the dog". The naive index says it is.
    expect(phraseMatches(naive(text), naive('cat dog'))).toBe(true);
    expect(phraseMatches(analyzer.index(text), analyzer.query('cat dog'))).toBe(false);
  });

  it('and fails to match the phrase that is actually there', () => {
    // Query and document agree on terms, and disagree on where the hole went.
    expect(phraseMatches(naive(text), analyzer.query('cat the dog'))).toBe(false);
    expect(phraseMatches(analyzer.index(text), analyzer.query('cat the dog'))).toBe(true);
  });

  it('and mixing the two sides breaks even a phrase with no stopwords near it', () => {
    const mixedDoc = naive('a cat sat down');
    expect(phraseMatches(mixedDoc, analyzer.query('cat sat'))).toBe(true);
    // The leading stopword moved everything by one on only one of the two sides,
    // which is invisible until a query anchors on the first word.
    expect(analyzer.index('a cat sat down').tokens[0]?.position).toBe(1);
    expect(mixedDoc.tokens[0]?.position).toBe(0);
  });
});

describe('ordinary phrase behaviour', () => {
  const doc = analyzer.index('red fox jumps over red fox again');

  it('finds every occurrence', () => {
    const hits = phraseMatch(doc, analyzer.query('red fox'));
    expect(hits.map((hit) => [hit.startOffset, hit.endOffset])).toEqual([
      [0, 7],
      [19, 26],
    ]);
  });

  it('returns hits sorted by where they start', () => {
    const hits = phraseMatch(doc, analyzer.query('red fox'));
    expect(hits[0]?.startOffset).toBeLessThan(hits[1]?.startOffset ?? 0);
  });

  it('gives offsets that slice the phrase back out of the source text', () => {
    const hit = phraseMatch(doc, analyzer.query('fox jumps'))[0];
    expect(doc.text.slice(hit?.startOffset, hit?.endOffset)).toBe('fox jumps');
  });

  it('reports the positions the hit covers', () => {
    const hit = phraseMatch(doc, analyzer.query('red fox'))[0];
    expect([hit?.startPosition, hit?.endPosition]).toEqual([0, 2]);
  });

  it('matches a single-term query at every occurrence', () => {
    expect(phraseMatch(doc, analyzer.query('fox')).length).toBe(2);
  });

  it('does not match a phrase that only occurs in reverse, at any slop', () => {
    // Lucene would find this at a cost of two. Slop here is measured over forward
    // gaps only, so a transposition is simply not a match.
    const forward = analyzer.index('red fox');
    expect(phraseMatches(forward, analyzer.query('fox red'), { slop: 10 })).toBe(false);
  });

  it('does not match a phrase whose words are simply absent', () => {
    expect(phraseMatches(doc, analyzer.query('blue whale'))).toBe(false);
  });

  it('allows a longer gap only when the slop budget covers it', () => {
    const spread = analyzer.index('fox ran quickly away home');
    expect(phraseMatches(spread, analyzer.query('fox away'), { slop: 1 })).toBe(false);
    expect(phraseMatches(spread, analyzer.query('fox away'), { slop: 2 })).toBe(true);
  });

  it('charges slop once per step, summed across the phrase', () => {
    const spread = analyzer.index('fox ran away then fox flew away');
    const hits = phraseMatch(spread, analyzer.query('fox away'), { slop: 2 });
    expect(hits.map((hit) => hit.slop)).toEqual([1, 1]);
  });

  it('returns nothing for a document that analyzed to no tokens', () => {
    expect(phraseMatch(analyzer.index('the of a'), analyzer.query('fox'))).toEqual([]);
  });
});

describe('index-time contraction', () => {
  const contracting = defineAnalyzer({
    filters: [
      { kind: 'lowercase' },
      { kind: 'stop', words: STOP },
      { kind: 'synonym', side: 'index', rules: [{ match: ['new', 'york'], emit: ['nyc'] }] },
    ],
  });
  const doc = contracting.index('the new york bridge opened');

  it('is reachable by the contracted term', () => {
    expect(phraseMatches(doc, contracting.query('nyc bridge'))).toBe(true);
  });

  it('is still reachable by the original wording', () => {
    expect(phraseMatches(doc, contracting.query('new york bridge'))).toBe(true);
  });

  it('does not let the alternate collapse the phrase that follows it', () => {
    // If `nyc` spanned one position instead of two, `nyc opened` would match.
    expect(phraseMatches(doc, contracting.query('nyc opened'))).toBe(false);
  });

  it('highlights the words that were actually in the text', () => {
    const hit = phraseMatch(doc, contracting.query('nyc bridge'))[0];
    expect(doc.text.slice(hit?.startOffset, hit?.endOffset)).toBe('new york bridge');
  });

  it('does not reach a document that never used the phrase', () => {
    expect(phraseMatches(contracting.index('old york bridge'), contracting.query('nyc bridge'))).toBe(
      false,
    );
  });
});

describe('query-time expansion', () => {
  const expanding = defineAnalyzer({
    filters: [
      { kind: 'lowercase' },
      { kind: 'synonym', side: 'query', rules: [{ match: ['nyc'], emit: ['new', 'york'] }] },
    ],
  });
  const query = expanding.query('nyc bridge');

  it('reaches a document indexed under the expanded wording', () => {
    expect(phraseMatches(expanding.index('new york bridge'), query)).toBe(true);
  });

  it('still reaches a document indexed under the original wording', () => {
    expect(phraseMatches(expanding.index('nyc bridge'), query)).toBe(true);
  });

  it('does not reach a document where the expansion is interrupted', () => {
    expect(phraseMatches(expanding.index('new jersey york bridge'), query)).toBe(false);
  });

  it('does not reach a document with only half the expansion', () => {
    expect(phraseMatches(expanding.index('new bridge'), query)).toBe(false);
  });

  it('reports each matching span once, at its cheapest reading', () => {
    const hits = phraseMatch(expanding.index('new york bridge'), query);
    expect(hits.length).toBe(1);
    expect(hits[0]?.slop).toBe(0);
  });
});

describe('shingles in a phrase', () => {
  const shingling = defineAnalyzer({
    filters: [{ kind: 'lowercase' }, { kind: 'stop', words: STOP }, { kind: 'shingle', size: 2 }],
  });

  it('collapse a two-word query onto one term without changing the answer', () => {
    const doc = shingling.index('the brown fox ran');
    const hits = phraseMatch(doc, shingling.query('brown fox'));
    expect(hits.length).toBe(1);
    expect(doc.text.slice(hits[0]?.startOffset, hits[0]?.endOffset)).toBe('brown fox');
  });

  it('do not create a bigram that spans a removed word', () => {
    const doc = shingling.index('cat the dog');
    expect(doc.tokens.some((token) => token.term === 'cat dog')).toBe(false);
    expect(phraseMatches(doc, shingling.query('cat dog'))).toBe(false);
  });
});

describe('phraseMatch refuses what it cannot answer', () => {
  it('rejects a query that analyzed to nothing', () => {
    expect(() => phraseMatch(analyzer.index('fox'), analyzer.query('the of a'))).toThrow(
      TokenStreamError,
    );
  });

  it('explains that the two possible answers differ by the whole corpus', () => {
    expect(() => phraseMatch(analyzer.index('fox'), analyzer.query('the'))).toThrow(
      /differ by the whole corpus/,
    );
  });

  it('rejects a negative slop', () => {
    expect(() => phraseMatch(analyzer.index('a'), analyzer.query('fox'), { slop: -1 })).toThrow(
      /non-negative integer/,
    );
  });

  it('rejects a fractional slop', () => {
    expect(() => phraseMatch(analyzer.index('a'), analyzer.query('fox'), { slop: 0.5 })).toThrow(
      /non-negative integer/,
    );
  });

  it('rejects a maxPaths of zero', () => {
    expect(() => phraseMatch(analyzer.index('a'), analyzer.query('fox'), { maxPaths: 0 })).toThrow(
      /positive integer/,
    );
  });

  it('stops rather than enumerate an exponential number of readings', () => {
    const expanding = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        { kind: 'synonym', side: 'query', rules: [{ match: ['nyc'], emit: ['new', 'york'] }] },
      ],
    });
    const query = expanding.query('nyc nyc nyc nyc nyc nyc nyc');
    expect(() => phraseMatch(expanding.index('anything'), query)).toThrow(/exponential/);
  });

  it('accepts the same query with a raised ceiling', () => {
    const expanding = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        { kind: 'synonym', side: 'query', rules: [{ match: ['nyc'], emit: ['new', 'york'] }] },
      ],
    });
    const query = expanding.query('nyc nyc nyc nyc nyc nyc nyc');
    expect(phraseMatch(expanding.index('anything'), query, { maxPaths: 256 })).toEqual([]);
  });
});

describe('explainLockstep', () => {
  it('reports agreement for a chain with no synonyms', () => {
    const report = explainLockstep(analyzer, 'the quick brown fox');
    expect(report.skeletonPositionsAgree).toBe(true);
    expect(report.termsOnlyAtIndex).toEqual([]);
    expect(report.termsOnlyAtQuery).toEqual([]);
    expect(report.notes).toEqual([]);
  });

  it('names the terms only one side produces', () => {
    const contracting = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        { kind: 'synonym', side: 'index', rules: [{ match: ['new', 'york'], emit: ['nyc'] }] },
      ],
    });
    const report = explainLockstep(contracting, 'new york');
    expect(report.termsOnlyAtIndex).toEqual(['nyc']);
    expect(report.termsOnlyAtQuery).toEqual([]);
    expect(report.notes.join(' ')).toMatch(/index-time synonyms/);
  });

  it('a contraction does not move the original words', () => {
    const contracting = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        { kind: 'synonym', side: 'index', rules: [{ match: ['new', 'york'], emit: ['nyc'] }] },
      ],
    });
    expect(explainLockstep(contracting, 'new york bridge').skeletonPositionsAgree).toBe(true);
  });

  it('an expansion does move them, and says why that is expected here', () => {
    const expanding = defineAnalyzer({
      filters: [
        { kind: 'lowercase' },
        { kind: 'synonym', side: 'query', rules: [{ match: ['nyc'], emit: ['new', 'york'] }] },
      ],
    });
    const report = explainLockstep(expanding, 'nyc bridge');
    expect(report.skeletonPositionsAgree).toBe(false);
    expect(report.notes.join(' ')).toMatch(/widens the span it sits on/);
  });

  it('carries both analyses so a caller can print them', () => {
    const report = explainLockstep(analyzer, 'the quick fox');
    expect(report.index.tokens.length).toBe(2);
    expect(report.query.tokens.length).toBe(2);
    expect(report.text).toBe('the quick fox');
  });
});
