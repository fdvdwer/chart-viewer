/* ============================================================================
 * bollinger.js — Bollinger Bands: SMA(length) ± mult · σ(close, length)
 *   σ = population standard deviation (same as TradingView).
 *   Optional squeeze shading: the bands sit INSIDE a Keltner channel
 *   (EMA(kc_len) ± kc_mult · ATR(kc_atr_len)) → volatility is compressed.
 *   Set the kc_* values to match the Keltner Channel indicator on the chart.
 *   BollingerIndicator.compute(bars, cfg) → [{ mid, up, dn, sd, squeeze }]
 * Causal; stops at the first replay placeholder. Helpers: _band_util.js.
 * ========================================================================== */
(function () {
  const U = (typeof window !== 'undefined' && window.BandUtil) || require('./_band_util.js');
  const DEFAULT_PARAMS = {
    length: 20, mult: 2, kc_len: 20, kc_atr_len: 20, kc_mult: 1.5,
    show: true, color: '#ab47bc', line_width: 1, show_mid: false, fill_opacity: 6,
    show_squeeze: true, sq_color: '#ff9800',
  };
  const PARAM_SCHEMA = [
    { type: 'section', label: '計算' },
    { key: 'length', label: 'SMA 週期（中線）', type: 'int', min: 1, max: 1000, default: 20 },
    { key: 'mult',   label: '標準差倍數', type: 'number', min: 0.1, max: 10, default: 2 },
    { type: 'section', label: '擠壓（布林縮進肯特納內）' },
    { key: 'show_squeeze', label: '顯示擠壓底色', type: 'bool', default: true },
    { key: 'kc_len',     label: '肯特納 EMA 週期', type: 'int', min: 1, max: 1000, default: 20 },
    { key: 'kc_atr_len', label: '肯特納 ATR 週期', type: 'int', min: 1, max: 1000, default: 20 },
    { key: 'kc_mult',    label: '肯特納 ATR 倍數', type: 'number', min: 0.1, max: 10, default: 1.5 },
    { key: 'sq_color',   label: '擠壓底色', type: 'color', default: '#ff9800' },
    { type: 'section', label: '顯示' },
    { key: 'show',         label: '顯示', type: 'bool', default: true },
    { key: 'color',        label: '顏色', type: 'color', default: '#ab47bc' },
    { key: 'line_width',   label: '線寬', type: 'int', min: 1, max: 5, default: 1 },
    { key: 'show_mid',     label: '顯示中線（SMA）', type: 'bool', default: false },
    { key: 'fill_opacity', label: '填色透明度 %', type: 'int', min: 0, max: 50, default: 6 },
  ];

  function compute(bars, cfg) {
    const c = { ...DEFAULT_PARAMS, ...(cfg || {}) }, N = U.realLength(bars), n = Math.max(1, c.length | 0);
    const m = U.sma(bars, n, N), s = U.stdev(bars, n, N);
    const ke = U.ema(bars, Math.max(1, c.kc_len | 0), N), ka = U.atr(bars, Math.max(1, c.kc_atr_len | 0), N);
    const out = new Array(bars.length).fill(null);
    for (let i = 0; i < N; i++) {
      if (m[i] == null) continue;
      const r = { mid: m[i], up: m[i] + c.mult * s[i], dn: m[i] - c.mult * s[i], sd: s[i], squeeze: false };
      if (ke[i] != null && ka[i] != null) r.squeeze = r.up < ke[i] + c.kc_mult * ka[i] && r.dn > ke[i] - c.kc_mult * ka[i];
      out[i] = r;
    }
    return out;
  }

  const KLC_NAME = 'Bollinger';
  const CALC_KEYS = ['length', 'mult', 'kc_len', 'kc_atr_len', 'kc_mult'];
  let ops;
  function buildTemplate() {
    return {
      name: KLC_NAME, shortName: 'BB',
      calcParams: CALC_KEYS.map(k => DEFAULT_PARAMS[k]),
      styles: { tooltip: { showRule: 'none' } },
      calc(dataList, ind) { return compute(dataList, ops.cfgFromCalc(ind && ind.calcParams)); },
      draw({ ctx, indicator, visibleRange, xAxis, yAxis, bounding }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden === true || ext.show === false) return false;
        const R = indicator && indicator.result; if (!Array.isArray(R) || !R.length) return false;
        const { from, to } = U.visible(R, visibleRange);
        const X = i => xAxis.convertToPixel(i), Y = v => yAxis.convertToPixel(v);
        const c = ext.color || '#ab47bc', lw = Math.max(1, Number(ext.line_width) || 1);
        const fa = Math.max(0, Math.min(50, Number(ext.fill_opacity) || 0)) / 100;
        ctx.save();
        if (ext.show_squeeze !== false) {              // full-height columns behind the bands
          ctx.fillStyle = U.rgba(ext.sq_color || '#ff9800', 0.10);
          const h = bounding ? bounding.height : ctx.canvas.height, half = (X(from + 1) - X(from)) / 2;
          let s = -1;
          for (let i = from; i <= to + 1; i++) {
            const on = i <= to && R[i] && R[i].squeeze;
            if (on && s < 0) s = i;
            if (!on && s >= 0) { const x1 = X(s) - half; ctx.fillRect(x1, 0, Math.max(1, X(i - 1) + half - x1), h); s = -1; }
          }
        }
        if (fa > 0) U.drawBand(ctx, R, 'up', 'dn', from, to, X, Y, U.rgba(c, fa));
        U.drawLine(ctx, R, 'up', from, to, X, Y, c, lw, [5, 3]);
        U.drawLine(ctx, R, 'dn', from, to, X, Y, c, lw, [5, 3]);
        if (ext.show_mid) U.drawLine(ctx, R, 'mid', from, to, X, Y, U.rgba(c, 0.7), lw, [2, 3]);
        ctx.restore();
        return false;
      },
    };
  }
  ops = U.instanceOps({ klcName: KLC_NAME, calcKeys: CALC_KEYS, defaults: DEFAULT_PARAMS, buildTemplate });

  const api = { type: 'bollinger', name: 'Bollinger Bands', defaultParams: { ...DEFAULT_PARAMS }, paramSchema: PARAM_SCHEMA,
    add: ops.add, remove: ops.remove, applyParams: ops.applyParams, compute };
  if (typeof klinecharts !== 'undefined') api.klineTemplate = buildTemplate();
  if (typeof window !== 'undefined') window.BollingerIndicator = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
