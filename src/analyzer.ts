import {
  type AnalyzedText,
  type TokenizerKind,
  AnalyzerConfigError,
  TokenStreamError,
  sealStream,
  renumber,
  tokenize,
} from './tokens.js';
import {
  type Filter,
  type Stream,
  type SynonymRule,
  asciiFoldFilter,
  fold,
  lowercaseFilter,
  minLengthFilter,
  shingleFilter,
  stopFilter,
  synonymFilter,
} from './filters.js';

export type Side = 'index' | 'query' | 'both';

export interface LowercaseSpec { kind: 'lowercase'; side?: Side }
export interface AsciiFoldSpec { kind: 'asciiFold'; side?: Side }
export interface StopSpec { kind: 'stop'; words: readonly string[]; side?: Side }
export interface MinLengthSpec { kind: 'minLength'; min: number; side?: Side }
/** `side` is required and never `both`. See `validateSide` for why. */
export interface SynonymSpec { kind: 'synonym'; side: 'index' | 'query'; rules: readonly SynonymRule[] }
/** `filler` stands in for a removed token so a shingle can span a hole honestly. */
export interface ShingleSpec { kind: 'shingle'; size: number; filler?: string; side?: Side }

export type FilterSpec =
  | LowercaseSpec
  | AsciiFoldSpec
  | StopSpec
  | MinLengthSpec
  | SynonymSpec
  | ShingleSpec;

export interface AnalyzerSpec {
  tokenizer?: TokenizerKind;
  filters: readonly FilterSpec[];
}

export interface Analyzer {
  /** The stream that goes into the index. */
  index(text: string): AnalyzedText;
  /** The stream a query is built from. */
  query(text: string): AnalyzedText;
  readonly indexChain: readonly string[];
  readonly queryChain: readonly string[];
}

const TOKENIZERS: readonly TokenizerKind[] = ['standard', 'whitespace'];
const NORMALISERS = new Set(['lowercase', 'asciiFold']);
const TERM_MATCHERS = new Set(['stop', 'synonym']);
const KINDS = ['lowercase', 'asciiFold', 'stop', 'minLength', 'synonym', 'shingle'];

function describe(spec: FilterSpec, index: number): string {
  const step = `step ${index + 1}`;
  switch (spec.kind) {
    case 'stop': return `${step} stop(${spec.words.length} words)`;
    case 'minLength': return `${step} minLength(${spec.min})`;
    case 'synonym': return `${step} synonym(${spec.side}, ${spec.rules.length} rules)`;
    case 'shingle': return `${step} shingle(${spec.size})`;
    default: return `${step} ${spec.kind}`;
  }
}

function checkTerm(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AnalyzerConfigError(
      `${label} is ${JSON.stringify(value)}, but every configured term must be a non-empty string. An empty or missing ` +
        `entry compares equal to nothing, so the filter looks configured while quietly doing less than you asked. ` +
        `Remove the entry or give it a term.`,
    );
  }
  if (/\s/u.test(value)) {
    throw new AnalyzerConfigError(
      `${label} is ${JSON.stringify(value)}, which contains whitespace. Both tokenizers split on whitespace, so no ` +
        `token can ever equal this string and the entry can never fire. Write a multi-word synonym as separate terms ` +
        `in its "match" array, and drop multi-word entries from a stop list entirely.`,
    );
  }
  return value;
}

/**
 * Configured terms are compared against tokens that already went through the
 * normalising filters. `The` in a stop list placed after `lowercase` therefore
 * never matches anything, which looks exactly like a stop list that works.
 */
function checkNormalised(term: string, label: string, before: readonly FilterSpec[]): void {
  for (const filter of before) {
    if (!NORMALISERS.has(filter.kind)) continue;
    const normalised = filter.kind === 'lowercase' ? term.toLowerCase() : fold(term);
    if (normalised !== term) {
      throw new AnalyzerConfigError(
        `${label} is ${JSON.stringify(term)}, but the chain applies ${filter.kind} before this filter runs, which ` +
          `would have turned it into ${JSON.stringify(normalised)}. The entry is compared against already-normalised ` +
          `tokens, so it can never match and the filter silently does nothing for that term. Write it as ` +
          `${JSON.stringify(normalised)}.`,
      );
    }
  }
}

function validateSide(spec: FilterSpec, index: number): void {
  if (spec.kind === 'synonym') {
    if (spec.side !== 'index' && spec.side !== 'query') {
      throw new AnalyzerConfigError(
        `${describe(spec, index)} must declare side "index" or "query", and got ${JSON.stringify(spec.side)}. ` +
          `Expanding synonyms on both sides multiplies the two expansions together: documents indexed under every ` +
          `alternate, queried with every alternate, match on pairs that share no original wording, and a phrase query ` +
          `then has to line up two independently widened position graphs. Pick a side. Index-time costs index size ` +
          `and needs a reindex to change; query-time costs query latency and takes effect immediately.`,
      );
    }
    return;
  }
  const side = spec.side ?? 'both';
  if (side === 'both') return;
  const why = NORMALISERS.has(spec.kind)
    ? `terms normalised on one side never equal the raw terms on the other, so ordinary term matches stop working`
    : `positions shift on one side only, so every phrase query compares gaps measured in two different coordinate ` +
      `systems and quietly stops matching`;
  throw new AnalyzerConfigError(
    `${describe(spec, index)} declares side ${JSON.stringify(side)}, but this filter runs at both call sites or at ` +
      `neither. A ${spec.kind} filter on one side only leaves the two streams disagreeing: ${why}. Remove the "side" ` +
      `field, or remove the filter.`,
  );
}

function validateSynonymRules(spec: SynonymSpec, index: number, before: readonly FilterSpec[]): void {
  if (!Array.isArray(spec.rules) || spec.rules.length === 0) {
    throw new AnalyzerConfigError(
      `${describe(spec, index)} has no rules. A synonym filter with an empty table still forces a side to be chosen ` +
        `and still walks every token while changing nothing, and an empty table is far more often configuration that ` +
        `failed to load than an intent. Add rules or remove the filter.`,
    );
  }

  const stopped = new Set<string>();
  let minLength = 0;
  for (const earlier of before) {
    if (earlier.kind === 'stop') for (const word of earlier.words) stopped.add(word);
    if (earlier.kind === 'minLength') minLength = Math.max(minLength, earlier.min);
  }

  const seen = new Set<string>();
  for (let r = 0; r < spec.rules.length; r++) {
    const rule = spec.rules[r];
    const label = `${describe(spec, index)} rule ${r}`;
    if (rule === undefined || !Array.isArray(rule.match) || !Array.isArray(rule.emit)) {
      throw new AnalyzerConfigError(
        `${label} is not a rule of the form { match: string[], emit: string[] }. Both arrays are required, because ` +
          `the shape of a rule decides how its output is laid out across positions and there is no safe default for ` +
          `a missing side of it.`,
      );
    }
    if (rule.match.length === 0 || rule.emit.length === 0) {
      throw new AnalyzerConfigError(
        `${label} has an empty "${rule.match.length === 0 ? 'match' : 'emit'}" array. A rule that matches nothing ` +
          `never fires, and a rule that emits nothing is a deletion dressed as a synonym. Use a stop filter if you ` +
          `meant to remove a term.`,
      );
    }
    for (let k = 0; k < rule.match.length; k++) {
      const term = checkTerm(rule.match[k], `${label} match[${k}]`);
      checkNormalised(term, `${label} match[${k}]`, before);
      if (stopped.has(term)) {
        throw new AnalyzerConfigError(
          `${label} matches on ${JSON.stringify(term)}, which an earlier stop filter has already removed from the ` +
            `stream, so the rule can never fire and the synonym table looks larger than it is. Either drop the word ` +
            `from the stop list, or move the synonym filter ahead of the stop filter so it sees the word.`,
        );
      }
      if (term.length < minLength) {
        throw new AnalyzerConfigError(
          `${label} matches on ${JSON.stringify(term)}, which is shorter than the minLength of ${minLength} applied ` +
            `earlier in the chain, so the token is gone before this rule is consulted and the rule can never fire. ` +
            `Lower the minLength filter or move the synonym filter ahead of it.`,
        );
      }
    }
    for (let k = 0; k < rule.emit.length; k++) {
      const term = checkTerm(rule.emit[k], `${label} emit[${k}]`);
      checkNormalised(term, `${label} emit[${k}]`, before);
      if (stopped.has(term)) {
        throw new AnalyzerConfigError(
          `${label} emits ${JSON.stringify(term)}, which an earlier stop filter removes. The word would be dropped ` +
            `when it comes from the text and kept when it comes from this rule, so whether it is searchable depends ` +
            `on how it got there. Emit a term that is not a stop word.`,
        );
      }
    }
    if (rule.match.length > 1 && rule.emit.length > 1) {
      throw new AnalyzerConfigError(
        `${label} maps ${rule.match.length} terms onto ${rule.emit.length} terms. Flattening a many-to-many rule into ` +
          `one stream means choosing which input position each output term sits on, and every choice makes some ` +
          `phrase query wrong. Split it into a rule that contracts the phrase to a single term and a rule that ` +
          `expands that term, or rewrite it as one-to-many.`,
      );
    }
    const key = rule.match.join(' ');
    if (seen.has(key)) {
      throw new AnalyzerConfigError(
        `${label} repeats the match sequence ${JSON.stringify(key)}, which an earlier rule already claims. Exactly ` +
          `one rule fires per span, so which of the two won would depend on rule order rather than on anything you ` +
          `declared. Merge them into one rule, or give them different match sequences.`,
      );
    }
    seen.add(key);
  }
}

function validateSpec(spec: AnalyzerSpec): { tokenizer: TokenizerKind; filters: FilterSpec[] } {
  const tokenizer = spec.tokenizer ?? 'standard';
  if (!TOKENIZERS.includes(tokenizer)) {
    throw new AnalyzerConfigError(
      `The tokenizer is ${JSON.stringify(tokenizer)}, which is not "standard" or "whitespace". The tokenizer decides ` +
        `where offsets and positions come from, so falling back to one of them would silently change what every ` +
        `phrase query means. Name one explicitly.`,
    );
  }
  if (!Array.isArray(spec.filters)) {
    throw new AnalyzerConfigError(
      `"filters" is ${JSON.stringify(spec.filters)}, but an analyzer is defined by an ordered array of filters, even ` +
        `when that array is empty. Pass [] for a tokenizer-only analyzer.`,
    );
  }
  const filters = [...spec.filters];

  for (let i = 0; i < filters.length; i++) {
    const filter = filters[i];
    if (filter === undefined || typeof filter !== 'object' || !KINDS.includes(filter.kind)) {
      const kind = (filter as { kind?: unknown } | undefined)?.kind;
      throw new AnalyzerConfigError(
        `Filter at step ${i + 1} has kind ${JSON.stringify(kind)}, which this module does not implement. Supported ` +
          `kinds are ${KINDS.join(', ')}. An unknown kind cannot be applied at one call site and skipped at the ` +
          `other without breaking parity, so it is rejected rather than ignored. Remove the entry, or express what ` +
          `you need with one of the supported kinds.`,
      );
    }
    validateSide(filter, i);
    const before = filters.slice(0, i);

    if (NORMALISERS.has(filter.kind)) {
      const j = before.findIndex((earlier) => TERM_MATCHERS.has(earlier.kind));
      if (j >= 0) {
        throw new AnalyzerConfigError(
          `${describe(filter, i)} normalises terms, but ${describe(before[j] as FilterSpec, j)} compares terms ` +
            `against a configured list and runs before it. The list is checked against raw tokens, so "The" at the ` +
            `start of a sentence survives while "the" mid-sentence is removed, and the two call sites then disagree ` +
            `about which positions exist at all. Move every normalising filter ahead of every filter that matches ` +
            `configured terms.`,
        );
      }
    }

    if (filter.kind === 'stop') {
      if (!Array.isArray(filter.words) || filter.words.length === 0) {
        throw new AnalyzerConfigError(
          `${describe(filter, i)} has an empty word list. A stop filter with nothing to remove still runs at both ` +
            `call sites and still costs a pass over the stream, and an empty list is far more often a word file that ` +
            `failed to load than an intent. Provide words or remove the filter.`,
        );
      }
      for (let k = 0; k < filter.words.length; k++) {
        const word = checkTerm(filter.words[k], `${describe(filter, i)} words[${k}]`);
        checkNormalised(word, `${describe(filter, i)} words[${k}]`, before);
      }
    }

    if (filter.kind === 'minLength' && (!Number.isInteger(filter.min) || filter.min < 1)) {
      throw new AnalyzerConfigError(
        `${describe(filter, i)} has min ${filter.min}, which must be an integer of at least 1. A minimum of 0 removes ` +
          `nothing, and a fractional minimum compares lengths against a value no term can have. Use a whole number ` +
          `of characters, or remove the filter.`,
      );
    }

    if (filter.kind === 'synonym') {
      const j = before.findIndex((earlier) => earlier.kind === 'synonym');
      if (j >= 0) {
        throw new AnalyzerConfigError(
          `${describe(filter, i)} is the second synonym filter in this chain. Two of them can sit on opposite sides, ` +
            `which is exactly the both-sides expansion a single filter refuses, and on the same side they would widen ` +
            `the same span twice. Merge the rule tables into one filter.`,
        );
      }
      validateSynonymRules(filter, i, before);
    }

    if (filter.kind === 'shingle') {
      if (!Number.isInteger(filter.size) || filter.size < 2 || filter.size > 4) {
        throw new AnalyzerConfigError(
          `${describe(filter, i)} has size ${filter.size}, which must be an integer between 2 and 4. A size of 1 ` +
            `emits the tokens that are already there, and sizes above 4 multiply index size for combinations that ` +
            `essentially never repeat. Pick a size in that range, or remove the filter.`,
        );
      }
      if (filter.filler !== undefined) {
        checkTerm(filter.filler, `${describe(filter, i)} filler`);
        checkNormalised(filter.filler, `${describe(filter, i)} filler`, before);
      }
      if (i !== filters.length - 1) {
        throw new AnalyzerConfigError(
          `${describe(filter, i)} is followed by ${describe(filters[i + 1] as FilterSpec, i + 1)}. Shingles are built ` +
            `from final terms, so any filter after them either rewrites a shingle as though it were a word or removes ` +
            `one of its parts while the shingle keeps quoting it. Put the shingle filter last.`,
        );
      }
      const j = before.findIndex((earlier) => earlier.kind === 'synonym');
      if (j >= 0) {
        throw new AnalyzerConfigError(
          `${describe(filter, i)} follows ${describe(before[j] as FilterSpec, j)}. After synonyms the stream is a ` +
            `graph carrying several readings of the same span, and a shingle would have to pick one of them to glue ` +
            `together, silently deciding that "nyc bridge" is a bigram of the text and "new york bridge" is not. Use ` +
            `synonyms or shingles, not both.`,
        );
      }
    }
  }

  return { tokenizer, filters };
}

function buildFilter(spec: FilterSpec): Filter {
  switch (spec.kind) {
    case 'lowercase': return lowercaseFilter();
    case 'asciiFold': return asciiFoldFilter();
    case 'stop': return stopFilter(new Set(spec.words));
    case 'minLength': return minLengthFilter(spec.min);
    case 'synonym': return synonymFilter(spec.rules);
    case 'shingle': return shingleFilter(spec.size, spec.filler);
  }
}

/**
 * Build one analyzer with two call sites.
 *
 * The two chains are derived from a single ordered spec rather than configured
 * separately, because the failure this is guarding against is a pair of chains
 * that were edited on different days. Anything that would let them drift apart in
 * a way that moves positions is rejected here, at definition time, rather than
 * surfacing months later as a phrase query that returns nothing.
 */
export function defineAnalyzer(spec: AnalyzerSpec): Analyzer {
  const { tokenizer, filters } = validateSpec(spec);

  const forSide = (side: 'index' | 'query'): { chain: string[]; filters: Filter[] } => {
    const chain: string[] = [`tokenizer(${tokenizer})`];
    const built: Filter[] = [];
    for (let i = 0; i < filters.length; i++) {
      const filter = filters[i];
      if (filter === undefined) continue;
      if (filter.kind === 'synonym' && filter.side !== side) continue;
      chain.push(describe(filter, i));
      built.push(buildFilter(filter));
    }
    return { chain, filters: built };
  };

  const indexSide = forSide('index');
  const querySide = forSide('query');

  const run = (text: string, built: readonly Filter[], where: string): AnalyzedText => {
    if (typeof text !== 'string') {
      throw new TokenStreamError(
        `${where}() was called with ${typeof text} instead of a string. Coercing it would produce offsets into a ` +
          `string the caller never had, so highlighting a match would point at text that does not exist. Pass the ` +
          `field value as a string.`,
      );
    }
    let stream: Stream = { tokens: tokenize(text, tokenizer), trailingGap: 0 };
    for (const filter of built) {
      stream = filter(stream);
      // Positions are re-derived between filters so the next one never reads a
      // stale position left behind by an insertion or a removal.
      renumber(stream.tokens);
    }
    return sealStream(text, stream.tokens, stream.trailingGap);
  };

  return {
    index: (text) => run(text, indexSide.filters, 'index'),
    query: (text) => run(text, querySide.filters, 'query'),
    indexChain: Object.freeze(indexSide.chain),
    queryChain: Object.freeze(querySide.chain),
  };
}

export interface LockstepReport {
  readonly text: string;
  readonly index: AnalyzedText;
  readonly query: AnalyzedText;
  readonly termsOnlyAtIndex: readonly string[];
  readonly termsOnlyAtQuery: readonly string[];
  /**
   * Whether the tokens the tokenizer produced land on the same positions at both
   * call sites. This is the comparison a term-set assertion cannot make.
   */
  readonly skeletonPositionsAgree: boolean;
  readonly notes: readonly string[];
}

/**
 * Run one piece of text through both call sites and report where they differ.
 *
 * Term-set equality is the check people write, and it is the check that passes
 * while positions are wrong. This reports both, and separates the differences
 * that are the point of the configuration from the ones that break phrases.
 */
export function explainLockstep(analyzer: Analyzer, text: string): LockstepReport {
  const indexed = analyzer.index(text);
  const queried = analyzer.query(text);

  const indexTerms = new Set(indexed.tokens.map((token) => token.term));
  const queryTerms = new Set(queried.tokens.map((token) => token.term));
  const termsOnlyAtIndex = [...indexTerms].filter((term) => !queryTerms.has(term)).sort();
  const termsOnlyAtQuery = [...queryTerms].filter((term) => !indexTerms.has(term)).sort();

  const skeleton = (analyzed: AnalyzedText): string[] =>
    analyzed.tokens
      .filter((token) => token.type === 'word' || token.type === 'number')
      .map((token) => `${token.position}:${token.term}`);
  const indexSkeleton = skeleton(indexed);
  const querySkeleton = skeleton(queried);
  const skeletonPositionsAgree =
    indexSkeleton.length === querySkeleton.length &&
    indexSkeleton.every((entry, i) => entry === querySkeleton[i]);

  const notes: string[] = [];
  if (termsOnlyAtIndex.length > 0) {
    notes.push(
      `Only the index side produces: ${termsOnlyAtIndex.join(', ')}. That is expected for index-time synonyms, and a ` +
        `query has to name the original wording to reach them.`,
    );
  }
  if (termsOnlyAtQuery.length > 0) {
    notes.push(
      `Only the query side produces: ${termsOnlyAtQuery.join(', ')}. That is expected for query-time synonyms, which ` +
        `reach documents indexed under the original wording.`,
    );
  }
  if (!skeletonPositionsAgree) {
    notes.push(
      `The two sides place the original words on different positions. With a one-to-many synonym rule this is ` +
        `expected: the expansion widens the span it sits on, and phraseMatch compensates by measuring gaps from each ` +
        `token's end position rather than its start. With no such rule configured it means a position-changing ` +
        `filter is running on one side only, and phrase queries will not match.`,
    );
  }
  if (indexed.trailingGap !== queried.trailingGap) {
    notes.push(
      `The trailing gaps differ (${indexed.trailingGap} at index time, ${queried.trailingGap} at query time). Tokens ` +
        `removed after the last surviving token leave a gap nothing downstream can carry, so it is reported here ` +
        `rather than encoded in a position.`,
    );
  }

  return Object.freeze({
    text,
    index: indexed,
    query: queried,
    termsOnlyAtIndex: Object.freeze(termsOnlyAtIndex),
    termsOnlyAtQuery: Object.freeze(termsOnlyAtQuery),
    skeletonPositionsAgree,
    notes: Object.freeze(notes),
  });
}
