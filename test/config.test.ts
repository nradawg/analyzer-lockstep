import { describe, expect, it } from 'vitest';
import {
  type AnalyzerSpec,
  type FilterSpec,
  AnalyzerConfigError,
  defineAnalyzer,
} from '../src/index.js';

const build = (spec: AnalyzerSpec): (() => unknown) => () => defineAnalyzer(spec);
const loose = (filters: unknown[]): AnalyzerSpec => ({ filters: filters as FilterSpec[] });

describe('a position-changing filter cannot run on one side only', () => {
  it('rejects a stop filter restricted to the index side', () => {
    expect(build(loose([{ kind: 'stop', words: ['the'], side: 'index' }]))).toThrow(
      AnalyzerConfigError,
    );
  });

  it('explains that the two sides would be measuring gaps differently', () => {
    expect(build(loose([{ kind: 'stop', words: ['the'], side: 'query' }]))).toThrow(
      /two different coordinate systems/,
    );
  });

  it('rejects a minLength filter restricted to one side', () => {
    expect(build(loose([{ kind: 'minLength', min: 3, side: 'index' }]))).toThrow(/both call sites/);
  });

  it('rejects a shingle filter restricted to one side', () => {
    expect(build(loose([{ kind: 'shingle', size: 2, side: 'query' }]))).toThrow(/both call sites/);
  });

  it('rejects a lowercase filter restricted to one side, for a different reason', () => {
    expect(build(loose([{ kind: 'lowercase', side: 'index' }]))).toThrow(
      /never equal the raw terms on the other/,
    );
  });

  it('accepts these filters with no side at all', () => {
    expect(build({ filters: [{ kind: 'lowercase' }, { kind: 'stop', words: ['the'] }] })).not.toThrow();
  });

  it('accepts an explicit side of "both"', () => {
    expect(build(loose([{ kind: 'stop', words: ['the'], side: 'both' }]))).not.toThrow();
  });
});

describe('a synonym filter has to pick a side', () => {
  const rules = [{ match: ['nyc'], emit: ['gotham'] }];

  it('rejects a missing side', () => {
    expect(build(loose([{ kind: 'synonym', rules }]))).toThrow(/must declare side/);
  });

  it('rejects side "both" and says what expanding twice costs', () => {
    expect(build(loose([{ kind: 'synonym', side: 'both', rules }]))).toThrow(
      /multiplies the two expansions together/,
    );
  });

  it('accepts the index side', () => {
    expect(build({ filters: [{ kind: 'synonym', side: 'index', rules }] })).not.toThrow();
  });

  it('accepts the query side', () => {
    expect(build({ filters: [{ kind: 'synonym', side: 'query', rules }] })).not.toThrow();
  });

  it('rejects two synonym filters, which is how both sides gets in through the back door', () => {
    expect(
      build({
        filters: [
          { kind: 'synonym', side: 'index', rules },
          { kind: 'synonym', side: 'query', rules: [{ match: ['a'], emit: ['b'] }] },
        ],
      }),
    ).toThrow(/second synonym filter/);
  });
});

describe('configured terms have to be reachable', () => {
  it('rejects a normaliser placed after a filter that matches configured terms', () => {
    expect(
      build({ filters: [{ kind: 'stop', words: ['the'] }, { kind: 'lowercase' }] }),
    ).toThrow(/Move every normalising filter ahead/);
  });

  it('rejects an uppercase stop word behind a lowercase filter', () => {
    expect(
      build({ filters: [{ kind: 'lowercase' }, { kind: 'stop', words: ['The'] }] }),
    ).toThrow(/can never match/);
  });

  it('names the term the entry should have been written as', () => {
    expect(
      build({ filters: [{ kind: 'asciiFold' }, { kind: 'stop', words: ['café'] }] }),
    ).toThrow(/"cafe"/);
  });

  it('rejects a multi-word stop entry no tokenizer can produce', () => {
    expect(build({ filters: [{ kind: 'stop', words: ['new york'] }] })).toThrow(
      /contains whitespace/,
    );
  });

  it('rejects an empty stop entry', () => {
    expect(build({ filters: [{ kind: 'stop', words: [''] }] })).toThrow(/non-empty string/);
  });

  it('rejects an empty stop list', () => {
    expect(build({ filters: [{ kind: 'stop', words: [] }] })).toThrow(/empty word list/);
  });

  it('rejects a synonym rule that matches a word an earlier stop filter removed', () => {
    expect(
      build({
        filters: [
          { kind: 'stop', words: ['the'] },
          { kind: 'synonym', side: 'index', rules: [{ match: ['the', 'big'], emit: ['huge'] }] },
        ],
      }),
    ).toThrow(/can never fire/);
  });

  it('rejects a synonym rule that emits a word an earlier stop filter removes', () => {
    expect(
      build({
        filters: [
          { kind: 'stop', words: ['a'] },
          { kind: 'synonym', side: 'index', rules: [{ match: ['one'], emit: ['a'] }] },
        ],
      }),
    ).toThrow(/depends on how it got there/);
  });

  it('rejects a synonym rule shorter than an earlier minLength', () => {
    expect(
      build({
        filters: [
          { kind: 'minLength', min: 4 },
          { kind: 'synonym', side: 'index', rules: [{ match: ['cat'], emit: ['feline'] }] },
        ],
      }),
    ).toThrow(/shorter than the minLength/);
  });

  it('allows the same rule when the synonym filter runs first', () => {
    expect(
      build({
        filters: [
          { kind: 'synonym', side: 'index', rules: [{ match: ['cat'], emit: ['feline'] }] },
          { kind: 'minLength', min: 4 },
        ],
      }),
    ).not.toThrow();
  });
});

describe('synonym rules that cannot be laid out unambiguously', () => {
  const withRules = (rules: unknown): AnalyzerSpec =>
    loose([{ kind: 'synonym', side: 'index', rules }]);

  it('rejects many-to-many, which has no correct flattening', () => {
    expect(
      build(withRules([{ match: ['big', 'apple'], emit: ['new', 'york'] }])),
    ).toThrow(/every choice makes some phrase query wrong/);
  });

  it('accepts many-to-one', () => {
    expect(build(withRules([{ match: ['big', 'apple'], emit: ['nyc'] }]))).not.toThrow();
  });

  it('accepts one-to-many', () => {
    expect(build(withRules([{ match: ['nyc'], emit: ['new', 'york'] }]))).not.toThrow();
  });

  it('rejects two rules claiming the same span', () => {
    expect(
      build(
        withRules([
          { match: ['nyc'], emit: ['gotham'] },
          { match: ['nyc'], emit: ['metropolis'] },
        ]),
      ),
    ).toThrow(/repeats the match sequence/);
  });

  it('rejects an empty rule table', () => {
    expect(build(withRules([]))).toThrow(/has no rules/);
  });

  it('rejects an empty match array', () => {
    expect(build(withRules([{ match: [], emit: ['x'] }]))).toThrow(/empty "match" array/);
  });

  it('rejects an empty emit array and points at the stop filter instead', () => {
    expect(build(withRules([{ match: ['x'], emit: [] }]))).toThrow(/Use a stop filter/);
  });

  it('rejects a rule that is not a rule', () => {
    expect(build(withRules([{ match: ['x'] }]))).toThrow(/match: string\[\], emit: string\[\]/);
  });

  it('rejects a whitespace-bearing match term', () => {
    expect(build(withRules([{ match: ['new york'], emit: ['nyc'] }]))).toThrow(
      /separate terms in its "match" array/,
    );
  });
});

describe('shingles', () => {
  it('must be the last filter in the chain', () => {
    expect(
      build({ filters: [{ kind: 'shingle', size: 2 }, { kind: 'lowercase' }] }),
    ).toThrow(/Put the shingle filter last/);
  });

  it('cannot follow a synonym filter', () => {
    expect(
      build({
        filters: [
          { kind: 'synonym', side: 'index', rules: [{ match: ['nyc'], emit: ['gotham'] }] },
          { kind: 'shingle', size: 2 },
        ],
      }),
    ).toThrow(/synonyms or shingles, not both/);
  });

  it('rejects a size of one', () => {
    expect(build({ filters: [{ kind: 'shingle', size: 1 }] })).toThrow(/between 2 and 4/);
  });

  it('rejects a size above four', () => {
    expect(build({ filters: [{ kind: 'shingle', size: 5 }] })).toThrow(/between 2 and 4/);
  });

  it('rejects a fractional size', () => {
    expect(build({ filters: [{ kind: 'shingle', size: 2.5 }] })).toThrow(/between 2 and 4/);
  });

  it('rejects a filler that a normaliser would have rewritten', () => {
    expect(
      build({ filters: [{ kind: 'lowercase' }, { kind: 'shingle', size: 2, filler: 'GAP' }] }),
    ).toThrow(/"gap"/);
  });
});

describe('the rest of the spec', () => {
  it('rejects an unknown tokenizer', () => {
    expect(build({ tokenizer: 'ngram' as 'standard', filters: [] })).toThrow(
      /"standard" or "whitespace"/,
    );
  });

  it('rejects a filters value that is not an array', () => {
    expect(build({ filters: undefined as unknown as FilterSpec[] })).toThrow(/ordered array/);
  });

  it('accepts an empty filter chain', () => {
    expect(build({ filters: [] })).not.toThrow();
  });

  it('rejects an unknown filter kind rather than skipping it', () => {
    expect(build(loose([{ kind: 'stemmer' }]))).toThrow(/does not implement/);
  });

  it('rejects a minLength of zero', () => {
    expect(build({ filters: [{ kind: 'minLength', min: 0 }] })).toThrow(/at least 1/);
  });

  it('names the offending step in the message', () => {
    expect(
      build(loose([{ kind: 'lowercase' }, { kind: 'stop', words: ['The'] }])),
    ).toThrow(/step 2/);
  });
});

describe('the two chains it builds', () => {
  const analyzer = defineAnalyzer({
    filters: [
      { kind: 'lowercase' },
      { kind: 'stop', words: ['the'] },
      { kind: 'synonym', side: 'index', rules: [{ match: ['nyc'], emit: ['gotham'] }] },
    ],
  });

  it('shares every filter that is not the synonym filter', () => {
    expect(analyzer.queryChain).toEqual(['tokenizer(standard)', 'step 1 lowercase', 'step 2 stop(1 words)']);
  });

  it('adds the synonym filter to the side that asked for it', () => {
    expect(analyzer.indexChain).toContain('step 3 synonym(index, 1 rules)');
    expect(analyzer.queryChain.join()).not.toContain('synonym');
  });

  it('reports the tokenizer it will use', () => {
    expect(analyzer.indexChain[0]).toBe('tokenizer(standard)');
  });
});

describe('every configuration error', () => {
  const broken: AnalyzerSpec[] = [
    loose([{ kind: 'stop', words: ['the'], side: 'index' }]),
    loose([{ kind: 'synonym', rules: [{ match: ['a'], emit: ['b'] }] }]),
    { filters: [{ kind: 'stop', words: [] }] },
    { filters: [{ kind: 'shingle', size: 9 }] },
    loose([{ kind: 'stemmer' }]),
  ];

  it('is an AnalyzerConfigError', () => {
    for (const spec of broken) expect(build(spec)).toThrow(AnalyzerConfigError);
  });

  it('says what to do about it, in sentences', () => {
    for (const spec of broken) {
      let message = '';
      try {
        defineAnalyzer(spec);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message.length).toBeGreaterThan(120);
      expect(message.trimEnd().endsWith('.')).toBe(true);
      expect(/\b(Remove|Provide|Pick|Merge|Move|Add|Write|Split|Use|Put|Name|Pass|Lower|Either)\b/.test(message)).toBe(true);
    }
  });
});
