export {
  type AnalyzedText,
  type Token,
  type TokenType,
  type TokenizerKind,
  AnalyzerConfigError,
  TokenStreamError,
  assertStreamValid,
  endPosition,
  enumeratePaths,
  formatTokens,
  positionsOf,
  renumber,
  termsOf,
  tokenize,
} from './tokens.js';

export { type SynonymRule } from './filters.js';

export {
  type Analyzer,
  type AnalyzerSpec,
  type AsciiFoldSpec,
  type FilterSpec,
  type LockstepReport,
  type LowercaseSpec,
  type MinLengthSpec,
  type ShingleSpec,
  type Side,
  type StopSpec,
  type SynonymSpec,
  defineAnalyzer,
  explainLockstep,
} from './analyzer.js';

export {
  type PhraseHit,
  type PhraseMatchOptions,
  phraseMatch,
  phraseMatches,
} from './phrase.js';
