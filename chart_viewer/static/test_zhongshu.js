/**
 * Tests for indicators/zhongshu.js computeZhongshu (pure).
 *
 * Run from chart_viewer/static/ with:
 *   node test_zhongshu.js
 *
 * Exit code = number of failures.
 */

global.window = {};
require('./indicators/zhongshu.js');
const { computeZhongshu } = global.window.ZhongshuIndicator;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`[PASS] ${name}`); }
  else { fail++; console.log(`[FAIL] ${name}${detail !== undefined ? '  — ' + JSON.stringify(detail) : ''}`); }
}
/** Build an alternating pivot seq from prices, starting with `first` type. */
function seqOf(prices, first) {
  let t = first;
  return prices.map((price, i) => {
    const p = { barIdx: i * 10, price, type: t };
    t = t === 'high' ? 'low' : 'high';
    return p;
  });
}

// 1. The worked example: L100 H120 L105 H118 L108 H125 L112 H140 L130
//    → one 中樞 [108, 118] over legs 1..6, left by leg 7 (130–140).
{
  const seq = seqOf([100, 120, 105, 118, 108, 125, 112, 140, 130], 'low');
  const { legs, zs } = computeZhongshu(seq);
  check('1.legs', legs.length === 8, legs.length);
  check('1.one.zone', zs.length === 1, zs);
  const z = zs[0] || {};
  check('1.band', z.zd === 108 && z.zg === 118, [z.zd, z.zg]);
  check('1.legs.range', z.beginLeg === 1 && z.endLeg === 6, [z.beginLeg, z.endLeg]);
  check('1.enter.exit', z.enterLeg === 0 && z.exitLeg === 7, [z.enterLeg, z.exitLeg]);
  check('1.peaks', z.dd === 105 && z.gg === 140, [z.dd, z.gg]);
  check('1.closed', z.open === false);
  check('1.bars', z.fromBar === 10 && z.toBar === 70, [z.fromBar, z.toBar]);
}

// 2. Clean uptrend (higher highs, higher lows, pullbacks never reach the
//    previous high): 'breakout' finds NO zone; chan.py's plain 'any' rule
//    calls every up→pullback→up a zone — the reason for the entry rule.
{
  const seq = seqOf([100, 120, 115, 140, 135, 160, 155, 180], 'low');
  const strict = computeZhongshu(seq, { entry: 'breakout' });
  const loose = computeZhongshu(seq, { entry: 'any', combine: false });
  check('2.breakout.none', strict.zs.length === 0, strict.zs);
  check('2.any.trivial', loose.zs.length > 0, loose.zs.length);
}

// 3. Trend → range → still ranging at the end: zone stays OPEN.
{
  const seq = seqOf([100, 130, 115, 128, 117, 126, 118, 127], 'low');
  const { zs } = computeZhongshu(seq);
  check('3.one.open', zs.length === 1 && zs[0].open === true && zs[0].exitLeg === null, zs);
  check('3.band', zs[0] && zs[0].zd === 117 && zs[0].zg === 128, zs[0] && [zs[0].zd, zs[0].zg]);
}

// 4. Two touching zones merge (combine on), stay separate (combine off).
//    Zone A [108,118]; leg 125→118 only TOUCHES its top, so it leaves
//    (extension needs a strict overlap) — the next zone B [118,125]
//    touches A, and touching counts for merging (chan.py combine 'zs',
//    equal=True) → one zone [108,125].
{
  const prices = [100, 120, 105, 118, 108, 125, 118, 130, 116, 126];
  const seq = seqOf(prices, 'low');
  const merged = computeZhongshu(seq, { combine: true });
  const split = computeZhongshu(seq, { combine: false });
  check('4.split.two', split.zs.length === 2, split.zs.map(z => [z.zd, z.zg]));
  check('4.merged.one', merged.zs.length === 1 && merged.zs[0].merged === 2, merged.zs.map(z => [z.zd, z.zg, z.merged]));
  if (merged.zs[0] && split.zs.length === 2) {
    check('4.merged.union', merged.zs[0].zd === Math.min(split.zs[0].zd, split.zs[1].zd)
      && merged.zs[0].zg === Math.max(split.zs[0].zg, split.zs[1].zg), merged.zs[0]);
  }
}

// 5. Downtrend mirror of 1 (types flipped): one zone, band mirrored.
{
  const seq = seqOf([200, 180, 195, 182, 192, 175, 188, 160, 170], 'high');
  const { zs } = computeZhongshu(seq);
  check('5.one.zone', zs.length === 1, zs);
  check('5.band', zs[0] && zs[0].zd === 182 && zs[0].zg === 192, zs[0] && [zs[0].zd, zs[0].zg]);
}

// 6. Degenerate inputs.
{
  check('6.empty', computeZhongshu([]).zs.length === 0);
  check('6.short', computeZhongshu(seqOf([1, 2, 1], 'low')).zs.length === 0);
}

console.log(`\n=== ${pass} passed, ${fail} failed ===`);
process.exit(fail);
