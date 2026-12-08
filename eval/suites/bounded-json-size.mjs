/* global Buffer */

/**
 * Bounded JSON byte accounting (#140 bounded-json-size suite).
 *
 * `estimateJsonBytesBounded` is the one place the runtime decides what a value costs against a byte
 * budget, and two budget consumers (`result-mapper`, `context-engine`) only have an honest number
 * because it does three hard things: it counts UTF-8 bytes rather than characters, it stops at
 * `limit + 1` instead of walking an unbounded payload, and it refuses to recurse forever through a
 * cycle while still charging a repeated sibling reference every time it is charged.
 *
 * The metrics are pinned twice over. Where the value is JSON-serialisable, the expected number is
 * `Buffer.byteLength(JSON.stringify(value))` — an independent oracle, so a hand-computed total cannot
 * hide a miscount. Where a value is deliberately not serialisable (a cycle, `undefined`, a lone
 * surrogate), the expected number is stated and commented, because there is no oracle to borrow.
 * Every metric is a `1`/`0`: a plausible wrong implementation turns it into `0`.
 */

// The module is internal to `@unified-mpc/mcp-server` (it is not re-exported from the package index),
// so the suite imports the built file the consumers import, by the same subpath.
import { estimateJsonBytesBounded } from '../../packages/mcp-server/dist/bounded-json-size.js';

export const name = 'bounded-json-size';

/**
 * The oracle. `JSON.stringify` is the spec for the bytes a value costs, so asking it for the UTF-8
 * length is an independent second opinion rather than a restatement of the implementation.
 */
const oracleBytes = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** "Unbounded" is expressed by the largest safe limit, which is also what a non-finite limit becomes. */
const probe = (value) => estimateJsonBytesBounded(value, Number.MAX_SAFE_INTEGER);

const sample = { path: 'src/a.ts', records: [1, 2, 3], ok: true };
const sampleBytes = oracleBytes(sample);

// A cycle has no JSON encoding at all: the module's contract is "the payload is at least `limit + 1`
// bytes", so the assertion is the exact saturated number rather than a serialised length.
const cycle = { name: 'cyclic' };
cycle.self = cycle;
const arrayCycle = [];
arrayCycle.push(arrayCycle);

// A limit far above the depth at which the walk would exhaust the stack: a walker that consults its
// visited set answers `limit + 1`, while one that never consults it recurses until the stack dies.
// The answer is captured rather than thrown so the metric can be a `0` instead of a harness crash.
const deepCycleAnswer = (() => {
  try {
    return estimateJsonBytesBounded(cycle, 1_000_000);
  } catch {
    return 'threw';
  }
})();

// Two keys naming one object: not a cycle, so both positions are charged. A walker that remembers
// visited objects globally (and never forgets on the way back up) charges the second reference as a
// cycle and returns `limit + 1` instead of the real size.
const shared = { x: 1 };
const diamond = { a: shared, b: shared };

const ownOnly = Object.create({ inherited: 'xyz' });
ownOnly.a = 1;
const hiddenOwn = { a: 1 };
Object.defineProperty(hiddenOwn, 'secret', { value: 'xyz', enumerable: false });

export async function run() {
  const primitives = {
    emptyObject: probe({}),
    emptyArray: probe([]),    undefinedAtTop: estimateJsonBytesBounded(undefined, 1000),
    undefinedTight: estimateJsonBytesBounded(undefined, 2),
    undefinedMember: probe({ a: undefined }),
    functionAtTop: estimateJsonBytesBounded(() => {}, 1000),
    nullAtTop: probe(null),
    falseAtTop: probe(false),
  };

  const strings = {
    ascii: probe('abc'),
    twoByte: probe('\u00e9'),
    threeByte: probe('\u20ac'),
    thaiWord: probe('\u0e23\u0e32\u0e22\u0e07\u0e32\u0e19'),
    pair: probe('\u{1f600}'),
    twoPairs: probe('\u{1f600}\u{1f600}'),
    loneHigh: probe('\ud800'),
    loneLow: probe('\udc00'),
    quotes: probe('a"b\\c'),
    shortControls: probe('\b\t\n\f\r'),
    otherControls: probe('\u0000\u001f'),
    deleteChar: probe('\u007f'),
    quotedKey: probe({ 'k"': 1 }),
  };

  return {
    metrics: {
      // ---- JSON byte totals against the oracle -------------------------------------------------
      // A plain object/array tree: the shape `result-mapper` charges.
      countsStructureBytes: probe(sample) === sampleBytes ? 1 : 0,
      // Empty containers still cost two bytes each; `{}` is not zero.
      countsEmptyContainers:
        primitives.emptyObject === 2 && primitives.emptyArray === 2 ? 1 : 0,
      // A limit that is exactly the container's own two bytes admits it: the bound is exclusive.
      // (A `>=` comparison reports three here and looks like it honoured the limit.)
      admitsContainerAtExactLimit:
        estimateJsonBytesBounded({}, 2) === 2 && estimateJsonBytesBounded([], 2) === 2 ? 1 : 0,
      // A scalar goes through its own branch, and that branch saturates too: without it the true
      // size leaks past the budget.
      saturatesScalarPrimitive:
        estimateJsonBytesBounded(123456789, 4) === 5 && estimateJsonBytesBounded(false, 3) === 4 ? 1 : 0,
      // Numbers are charged by their JSON spelling, which is not their source text: 1e21 serialises
      // as `1e+21`, `-0` as `0`, and a non-finite number as `null`.
      countsNumbersByJsonSpelling:
        probe(1e21) === oracleBytes(1e21)
          && probe(-0) === oracleBytes(-0)
          && probe(Number.NaN) === oracleBytes(Number.NaN)
          && probe(Number.POSITIVE_INFINITY) === oracleBytes(Number.POSITIVE_INFINITY)
          ? 1
          : 0,
      // The string branch has its own bound, with the same exclusive comparison: five bytes admitted
      // at a limit of five, saturated one byte below, and an empty string admitted at exactly the
      // two bytes of its quotes.
      admitsStringAtExactLimit:
        estimateJsonBytesBounded('abc', 5) === 5
          && estimateJsonBytesBounded('abc', 4) === 5
          && estimateJsonBytesBounded('', 2) === 2
          ? 1
          : 0,
      // `null`/`false` are serialised, not treated as absent.
      countsScalarMembers: primitives.nullAtTop === 4 && primitives.falseAtTop === 5 ? 1 : 0,
      // Nested commas and brackets: `[1,[2,3],{}]` is twelve bytes, so a walker that forgets the
      // separators under-counts. Stated literally because the fixture is small enough to count.
      countsArraySeparators: probe([1, [2, 3], {}]) === 12 ? 1 : 0,

      // ---- UTF-8, not characters ---------------------------------------------------------------
      // Three ASCII characters inside quotes.
      countsAsciiStringBytes: strings.ascii === 5 ? 1 : 0,
      // `é` is one character and two bytes.
      countsTwoByteCharacter: strings.twoByte === 4 ? 1 : 0,
      // `€` is one character and three bytes.
      countsThreeByteCharacter: strings.threeByte === 5 ? 1 : 0,
      // "รายงาน" is six characters and eighteen bytes: the case where `.length` and byte counting
      // diverge most sharply, and the reason the oracle is `Buffer.byteLength` and not `String.length`.
      countsThaiBytes: strings.thaiWord === 2 + 3 * 6 ? 1 : 0,
      // A surrogate pair encodes to four bytes, and `JSON.stringify` keeps it as one code point.
      countsSurrogatePair: strings.pair === 6 ? 1 : 0,
      // Two pairs are eight bytes of content: a walker that fails to consume the low surrogate
      // charges each pair twice.
      countsAdjacentSurrogatePairs: strings.twoPairs === 10 ? 1 : 0,
      // A lone surrogate is not valid UTF-8, so `JSON.stringify` escapes it as `\ud800`: six bytes
      // of content. Stated literally because the escape is the rule being pinned, not the length.
      escapesLoneHighSurrogate: strings.loneHigh === 8 ? 1 : 0,
      escapesLoneLowSurrogate: strings.loneLow === 8 ? 1 : 0,
      // `a"b\c` is five characters: the two escaped characters become two bytes each.
      escapesQuoteAndBackslash: strings.quotes === 9 ? 1 : 0,
      // `\b\t\n\f\r` are the five controls with two-character escapes.
      escapesShortControls: strings.shortControls === 12 ? 1 : 0,
      // Every other control becomes `\u00XX`: six characters each.
      escapesOtherControls: strings.otherControls === 14 ? 1 : 0,
      // DEL is not escaped by `JSON.stringify`, so it stays one byte.
      keepsDeleteUnescaped: strings.deleteChar === 3 ? 1 : 0,
      // A key is charged as a JSON string — quotes included, escapes honoured — plus the colon.
      countsKeyAsJsonString: strings.quotedKey === 9 ? 1 : 0,

      // ---- Which properties are members --------------------------------------------------------
      // An inherited enumerable property is not in the JSON, so it is not charged. A `for...in`
      // without the own-property guard counts it.
      ignoresInheritedProperties: probe(ownOnly) === oracleBytes({ a: 1 }) ? 1 : 0,
      // And a non-enumerable own property is likewise not charged.
      ignoresNonEnumerableOwn: probe(hiddenOwn) === oracleBytes({ a: 1 }) ? 1 : 0,

      // ---- Saturation --------------------------------------------------------------------------
      // Over the limit the answer is exactly `limit + 1`, which is what makes the caller's
      // "is this over budget" test cheap and non-allocating.
      saturatesAtLimitPlusOne: estimateJsonBytesBounded(sample, 10) === 11 ? 1 : 0,
      // At exactly the size the answer is the size: the comparison is `>` and not `>=`.
      returnsExactAtBoundary: estimateJsonBytesBounded(sample, sampleBytes) === sampleBytes ? 1 : 0,
      // One byte below the size it still reports the true size, because `limit + 1` is the size.
      saturatesOneByteBelow: estimateJsonBytesBounded(sample, sampleBytes - 1) === sampleBytes ? 1 : 0,
      // A string that starts inside the budget and only crosses it mid-scan must stop with exactly
      // `limit + 1`; at limit 12 a 64-character string is 66 bytes, so a scan that only checks the
      // entry price answers 66. The pair below the limit (`'x'.repeat(10)` at 12 is exactly 12) shows
      // the stop is conditional rather than a blanket `limit + 1`.
      stopsStringScanAtLimit:
        estimateJsonBytesBounded('x'.repeat(64), 12) === 13
          && estimateJsonBytesBounded('x'.repeat(10), 12) === 12
          ? 1
          : 0,
      // A zero budget is reachable (`Math.max(0, budget - consumed)` in `context-engine`), so it must
      // behave like any other finite limit — one byte over — and not fall back to "unbounded".
      pinsZeroLimit: estimateJsonBytesBounded(sample, 0) === 1 && estimateJsonBytesBounded('', 0) === 1 ? 1 : 0,
      // Deep in a nested payload the saturation is still exact, and the walk really descends: the
      // fixture's first key costs six bytes against a limit of twelve, so the only way to answer 13
      // is to charge the nested string something. A walker that stops charging children returns 8.
      saturatesExactlyWhenNested:
        estimateJsonBytesBounded({ a: { b: 'x'.repeat(64) } }, 12) === 13 ? 1 : 0,
      // A fractional limit is floored: 10.9 admits ten bytes, so a twelve-byte sample saturates to
      // eleven. A `Math.ceil` variant reports twelve and looks like it honoured the limit.
      floorsFractionalLimit: estimateJsonBytesBounded(sample, 10.9) === 11 ? 1 : 0,
      // A negative limit is not a budget of zero: it normalises to "unbounded", so the true size is
      // reported rather than `0 + 1`.
      treatsNegativeLimitAsUnbounded: estimateJsonBytesBounded(sample, -5) === sampleBytes ? 1 : 0,
      // As is `NaN`, which is the shape an unset or mis-parsed budget takes. The absolute cases
      // matter: under `NaN` every `bytes > limit` test is false, so a walk that never normalises it
      // still reports the true size for a serialisable value. Only the values that add something to
      // the limit expose it — the four-byte cap for `undefined` and the saturated cycle — because
      // `NaN + 1` is `NaN` and one `NaN` would disable every later bound.
      treatsNonFiniteLimitAsUnbounded:
        estimateJsonBytesBounded(sample, Number.NaN) === sampleBytes
          && estimateJsonBytesBounded(undefined, Number.NaN) === 4
          && estimateJsonBytesBounded(cycle, Number.NaN) === Number.MAX_SAFE_INTEGER + 1
          ? 1
          : 0,

      // ---- Values with no JSON encoding --------------------------------------------------------
      // `JSON.stringify(undefined)` is `undefined`, so the module reports a fixed four-byte ceiling —
      // not `limit + 1`, which would be 1001 here and would poison a running budget.
      treatsUndefinedAsFourBytes: primitives.undefinedAtTop === 4 ? 1 : 0,
      // Under a tight limit the same value costs `limit + 1`, so the ceiling is a cap and not a floor.
      treatsUndefinedAsLimitWhenTight: primitives.undefinedTight === 3 ? 1 : 0,
      // A function is absent from the JSON just like `undefined`, and costs the same cap.
      treatsFunctionAsFourBytes: primitives.functionAtTop === 4 ? 1 : 0,
      // As an object member there is no oracle to borrow, because the contract deliberately differs
      // from serialisation: `JSON.stringify({ a: undefined })` drops the member,
      // but the budget must not treat a dropped-shaped member as free, so it is charged
      // `{` `"a"` `:` `}` = 2 + 3 + 1 + 4 = 10. Stated literally; this is the conservative direction.
      chargesUnserialisableMember: primitives.undefinedMember === 10 ? 1 : 0,

      // ---- Cycles and repeated references ------------------------------------------------------
      // A cycle has no size, so it is reported as over the limit rather than recursing until the
      // stack dies: 1000 + 1.
      refusesCycleAtLimitPlusOne: estimateJsonBytesBounded(cycle, 1000) === 1001 ? 1 : 0,
      // The same through an array, which takes the other branch of the walker.
      refusesCycleThroughArray: estimateJsonBytesBounded(arrayCycle, 1000) === 1001 ? 1 : 0,
      // And it stops on its own rather than on a stack overflow: with a limit no finite walk could
      // reach, the saturated answer still comes back as a number.
      refusesDeepCycleWithoutOverflow: deepCycleAnswer === 1_000_001 ? 1 : 0,
      // The visited set is per path, not global: a shared object reached twice is charged twice, so
      // the answer is the real serialised size and not a false saturation.
      countsSharedReferenceTwice: probe(diamond) === oracleBytes(diamond) ? 1 : 0,
      // A `toJSON` hook is not consulted: the module charges the object it was handed, not what a
      // serialiser would emit for it. `{ toJSON, a: 1 }` is 2 + 8 + 1 + 4 + 1 + 3 + 1 + 1 = 21,
      // while `JSON.stringify` would emit `"Z"` — three bytes. This is the one place the contract
      // is intentionally wider than serialisation, so it is stated rather than inferred.
      chargesToJsonObjectAsPlainObject: probe({ toJSON: () => 'Z', a: 1 }) === 21 ? 1 : 0,
    },
    direction: Object.fromEntries(
      [
        'countsStructureBytes',
        'countsEmptyContainers',
        'admitsContainerAtExactLimit',
        'saturatesScalarPrimitive',
        'countsNumbersByJsonSpelling',
        'admitsStringAtExactLimit',
        'countsScalarMembers',
        'countsArraySeparators',
        'countsAsciiStringBytes',
        'countsTwoByteCharacter',
        'countsThreeByteCharacter',
        'countsThaiBytes',
        'countsSurrogatePair',
        'countsAdjacentSurrogatePairs',
        'escapesLoneHighSurrogate',
        'escapesLoneLowSurrogate',
        'escapesQuoteAndBackslash',
        'escapesShortControls',
        'escapesOtherControls',
        'keepsDeleteUnescaped',
        'countsKeyAsJsonString',
        'ignoresInheritedProperties',
        'ignoresNonEnumerableOwn',
        'saturatesAtLimitPlusOne',
        'returnsExactAtBoundary',
        'saturatesOneByteBelow',
        'stopsStringScanAtLimit',
        'pinsZeroLimit',
        'saturatesExactlyWhenNested',
        'floorsFractionalLimit',
        'treatsNegativeLimitAsUnbounded',
        'treatsNonFiniteLimitAsUnbounded',
        'treatsUndefinedAsFourBytes',
        'treatsUndefinedAsLimitWhenTight',
        'treatsFunctionAsFourBytes',
        'chargesUnserialisableMember',
        'refusesCycleAtLimitPlusOne',
        'refusesCycleThroughArray',
        'refusesDeepCycleWithoutOverflow',
        'countsSharedReferenceTwice',
        'chargesToJsonObjectAsPlainObject',
      ].map((metric) => [metric, 'higher']),
    ),
  };
}
