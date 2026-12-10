/* ============================================================================
 * keltner.js — Keltner Channel: EMA(length) ± mult · ATR(atr_len)
 *   ATR = Wilder RMA of the true range (same as TradingView's default).
 *   KeltnerIndicator.compute(bars, cfg) → [{ mid, up, dn, atr }]
 * Causal; stops at the first replay placeholder. Helpers: _band_util.js.
 * ========================================================================== */
(function () {
  const U = (typeof window !== 'undefined' && window.BandUtil) || require('./_band_util.js');
  const DEFAULT_PARAMS = {
    length: 20, atr_len: 20, mult: 1.5,
    show: true, color: '#26a69a', line_width: 1, show_mid: false, fill_opacity: 6,
  };
  const PARAM_SCHEMA = [
    { type: 'section', label: '計算' },
    { key: 'length',  label: 'EMA 週期（中線）', type: 'int', min: 1, max: 1000, default: 20 },
    { key: 'atr_len', label: 'ATR 週期', type: 'int', min: 1, max: 1000, default: 20 },
    { key: 'mult',    label: 'ATR 倍數', type: 'number', min: 0.1, max: 10, default: 1.5 },
    { type: 'section', label: '顯示' },
    { key: 'show',         label: '顯示', type: 'bool', default: true },
    { key: 'color',        label: '顏色', type: 'color', default: '#26a69a' },
    { key: 'line_width',   label: '線寬', type: 'int', min: 1, max: 5, default: 1 },
    { key: 'show_mid',     label: '顯示中線（EMA）', type: 'bool', default: false },
    { key: 'fill_opacity', label: '填色透明度 %', type: 'int', min: 0, max: 50, default: 6 },
  ];

  function compute(bars, cfg) {
    const c = { ...DEFAULT_PARAMS, ...(cfg || {}) }, N = U.realLength(bars);
    const e = U.ema(bars, Math.max(1, c.length | 0), N), a = U.atr(bars, Math.max(1, c.atr_len | 0), N);
    const out = new Array(bars.length).fill(null);
    for (let i = 0; i < N; i++) {
      if (e[i] == null || a[i] == null) continue;
      out[i] = { mid: e[i], up: e[i] + c.mult * a[i], dn: e[i] - c.mult * a[i], atr: a[i] };
    }
    return out;
  }

  const KLC_NAME = 'Keltner';
  let ops;
  function buildTemplate() {
    return {
      name: KLC_NAME, shortName: 'KC',
      calcParams: [DEFAULT_PARAMS.length, DEFAULT_PARAMS.atr_len, DEFAULT_PARAMS.mult],
      styles: { tooltip: { showRule: 'none' } },
      calc(dataList, ind) { return compute(dataList, ops.cfgFromCalc(ind && ind.calcParams)); },
      draw({ ctx, indicator, visibleRange, xAxis, yAxis }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden === true || ext.show === false) return false;
        const R = indicator && indicator.result; if (!Array.isArray(R) || !R.length) return false;
        const { from, to } = U.visible(R, visibleRange);
        const X = i => xAxis.convertToPixel(i), Y = v => yAxis.convertToPixel(v);
        const c = ext.color || '#26a69a', lw = Math.max(1, Number(ext.line_width) || 1);
        const fa = Math.max(0, Math.min(50, Number(ext.fill_opacity) || 0)) / 100;
        ctx.save();
        if (fa > 0) U.drawBand(ctx, R, 'up', 'dn', from, to, X, Y, U.rgba(c, fa));
        U.drawLine(ctx, R, 'up', from, to, X, Y, c, lw);
        U.drawLine(ctx, R, 'dn', from, to, X, Y, c, lw);
        if (ext.show_mid) U.drawLine(ctx, R, 'mid', from, to, X, Y, U.rgba(c, 0.7), lw, [2, 3]);
        ctx.restore();
        return false;
      },
    };
  }
  ops = U.instanceOps({ klcName: KLC_NAME, calcKeys: ['length', 'atr_len', 'mult'], defaults: DEFAULT_PARAMS, buildTemplate });

  const api = { type: 'keltner', name: 'Keltner Channel', defaultParams: { ...DEFAULT_PARAMS }, paramSchema: PARAM_SCHEMA,
    add: ops.add, remove: ops.remove, applyParams: ops.applyParams, compute };
  if (typeof klinecharts !== 'undefined') api.klineTemplate = buildTemplate();
  if (typeof window !== 'undefined') window.KeltnerIndicator = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
