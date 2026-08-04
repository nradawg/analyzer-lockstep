# analyzer-lockstep

One analyzer, two call sites. Text is analyzed once when a document is indexed and again when a query is parsed, and the two have to agree about more than which terms came out.

```ts
import { defineAnalyzer, phraseMatch } from 'analyzer-lockstep';

const analyzer = defineAnalyzer({
  filters: [
    { kind: 'lowercase' },
    { kind: 'stop', words: ['the', 'a', 'an', 'of'] },
    { kind: 'synonym', side: 'index', rules: [{ match: ['new', 'york'], emit: ['nyc'] }] },
  ],
});

const doc = analyzer.index('The New York bridge opened');
const query = analyzer.query('nyc bridge');

phraseMatch(doc, query);
// [{ startOffset: 4, endOffset: 19, startPosition: 1, endPosition: 4, slop: 0,
//    terms: ['nyc', 'bridge'] }]

phraseMatch(doc, analyzer.query('nyc opened'));  // []
```

## The stopword filter everyone writes first

```ts
tokens.filter(t => !stopwords.has(t.term))
```

It produces exactly the right terms. Every assertion written against `terms.sort()` passes. It is also wrong, and the way it is wrong does not show up until someone runs a phrase query.

Positions in a token stream are not array indexes. Each token carries a `positionIncrement`, and its absolute position is the running sum. Removing a token has to hand its increment to the next survivor, so the slot it occupied stays empty:

```
cat the dog          cat@0            dog@2      correct
cat the dog          cat@0  dog@1                filtered
```

With the hole gone, `"cat dog"` as a phrase matches a document that reads *cat the dog*. Nothing in the index records that a word was ever there. In the other direction the same bug loses real matches: a query for `"cat the dog"` analyzes to `cat@0 dog@2` and finds nothing, because the document says they are adjacent.

The first fix people reach for is to remember the token that was just removed and add its increment to the next one. That is correct for one stopword and wrong for two:

```
cat the of dog       cat@0            dog@3      correct
cat the of dog       cat@0        dog@2          remembers only the last removal
```

`dropTokens` accumulates across a run of removals instead. Because increments telescope, adding the accumulated total to the next survivor leaves every absolute position downstream identical to what it was before filtering, which is the invariant the tests assert directly.

Removing the *last* token of a field has nowhere to put the increment. That gap is reported as `trailingGap` rather than dropped, because `cat the` and `cat` are different fields and pretending otherwise is the same class of lie.

## Alternates share a position, they do not take one

A synonym is not a replacement. `quick` stays where it is and `fast` is added beside it with an increment of 0, so both sit on the same position and nothing after them moves. Shingles work the same way: `brown fox` is emitted as an alternate of `brown`, not as a token of its own.

Multi-word rules need a second field. `new york -> nyc` puts `nyc` on the position of `new` with a `positionLength` of 2, so a phrase query stepping through the alternate lands after `york` instead of on top of it. Without that, `"nyc opened"` matches *new york bridge opened*, because `nyc` and `opened` look adjacent.

The reverse case, `nyc -> new york`, is the one Lucene calls a position graph. The source token is widened to span the expansion and the injected terms advance the cursor themselves, so both readings of the span end on the same position. `phraseMatch` measures every gap from a token's **end** position rather than its start, on both sides, which is what lets a contracted index line up against an expanded query.

Two things this refuses rather than guess at:

- **Many-to-many rules.** `big apple -> new york` requires deciding which input position each output term sits on, and every choice makes some phrase query wrong. Split it into a contraction and an expansion.
- **A shingle across a hole.** `cat the dog` does not produce the bigram `cat dog`, because the text never said that. Configure a `filler` and it emits `cat _ dog` instead, spanning three positions and saying out loud that something was removed.

## Where the two call sites are allowed to differ

The chains are derived from one ordered spec rather than configured separately, because the failure being prevented is a pair of chains edited on different days. `defineAnalyzer` rejects, at definition time:

- **A position-changing filter on one side only.** A `stop` filter that runs at index time and not at query time leaves the two sides measuring gaps in different coordinate systems, and every phrase query silently stops matching.
- **A synonym filter without a side, or on both.** Expanding on both sides multiplies the two expansions together and makes documents reachable through pairs that share no original wording. Index-time costs index size and needs a reindex to change; query-time costs latency and takes effect immediately. There is no third answer.
- **A normaliser placed after a filter that matches configured terms.** With `lowercase` after `stop`, the entry `the` removes `the` mid-sentence and leaves `The` at the start of one, so the same word occupies a position in some documents and not others.
- **Configured terms a normaliser would have rewritten.** `café` in a stop list behind `asciiFold` can never match; the error names `cafe`.
- **Rules that can never fire.** A synonym rule matching a word an earlier `stop` filter already removed, or shorter than an earlier `minLength`.
- **Two rules claiming the same span,** where which one wins would depend on rule order rather than on anything declared.

`explainLockstep(analyzer, text)` runs one string through both sides and reports the term differences separately from the position differences, since the first is usually the point of the configuration and the second is usually a bug.

## Known limitations

**Slop is measured over forward gaps only.** Lucene finds `"fox red"` in *red fox* at a cost of 2. This does not: a candidate whose position is before the end of the token already matched is skipped, so transposed matches are never returned. Raising slop does not change that.

**A trailing hole is not part of any position.** `cat the` and `cat` produce the same single-token path and therefore the same phrase matches. The difference is visible in `trailingGap` and `width`, and a caller who cares has to compare those explicitly.

**The index does not record which token was removed, only that one was.** A query for `"cat a dog"` matches a document reading *cat the dog*, because both analyze to a hole of one. This is the standard tradeoff and is why the stop list must be identical on both sides.

**Case-sensitive stop lists and synonym tables are not supported.** Every term-matching filter must sit after every normaliser, so configured terms are always compared against normalised tokens.

**One rule fires per span.** Rules are tried longest-match-first at each anchor, and the span a rule consumes is not re-scanned. A rule that would have matched inside a longer rule's span never sees it.

**Token counts are not bounded.** `phraseMatch` caps how many readings of the *query* graph it will enumerate via `maxPaths`, but nothing caps the size of a document's stream. A field with many one-to-many synonyms grows linearly in tokens and the phrase walk is quadratic in the worst case.

## Test

```bash
npm install
npm test   # 144 tests: holes, alternates, position graphs, offsets, configuration refusals
```

The suite includes the naive filter and the half-fixed one, and asserts that both produce exactly the terms the correct filter produces before showing where each one breaks.

## License

MIT
