/* ============================================================================
 * ma.js — MA (moving average of close, SMA or EMA)
 *   MAIndicator.compute(bars, cfg) → [{ ma, cross }]   (null during warm-up)
 *   cross: +1 = this bar's CLOSE crossed above the MA, −1 = below, 0 = none.
 * Causal; stops at the first replay placeholder. Helpers: _band_util.js.
 * ========================================================================== */
(function () {
  const U = (typeof window !== 'undefined' && window.BandUtil) || require('./_band_util.js');
  const DEFAULT_PARAMS = {
    length: 20, ma_type: 'sma',
    show: true, color: '#ffd600', line_width: 2, show_cross: false,
  };
  const PARAM_SCHEMA = [
    { type: 'section', label: '計算' },
    { key: 'length',  label: '週期', type: 'int', min: 1, max: 1000, default: 20 },
    { key: 'ma_type', label: '種類', type: 'enum', default: 'sma', options: [
      { value: 'sma', label: 'SMA 簡單均線' }, { value: 'ema', label: 'EMA 指數均線' }] },
    { type: 'section', label: '顯示' },
    { key: 'show',       label: '顯示', type: 'bool', default: true },
    { key: 'color',      label: '顏色', type: 'color', default: '#ffd600' },
    { key: 'line_width', label: '線寬', type: 'int', min: 1, max: 5, default: 2 },
    { key: 'show_cross', label: '收盤穿越均線標記 ▲▼', type: 'bool', default: false },
  ];

  function compute(bars, cfg) {
    const c = { ...DEFAULT_PARAMS, ...(cfg || {}) }, n = Math.max(1, c.length | 0), N = U.realLength(bars);
    const v = c.ma_type === 'ema' ? U.ema(bars, n, N) : U.sma(bars, n, N);
    const out = new Array(bars.length).fill(null);
    let prev = 0;
    for (let i = 0; i < N; i++) {
      if (v[i] == null) continue;
      const cl = bars[i].close, side = cl > v[i] ? 1 : cl < v[i] ? -1 : 0;
      out[i] = { ma: v[i], cross: side && prev && side !== prev ? side : 0 };
      if (side) prev = side;
    }
    return out;
  }

  const KLC_NAME = 'SimpleMA';
  let ops;
  function buildTemplate() {
    return {
      name: KLC_NAME, shortName: 'MA',
      calcParams: [DEFAULT_PARAMS.length, DEFAULT_PARAMS.ma_type],
      styles: { tooltip: { showRule: 'none' } },
      calc(dataList, ind) { return compute(dataList, ops.cfgFromCalc(ind && ind.calcParams)); },
      draw({ ctx, kLineDataList, indicator, visibleRange, xAxis, yAxis }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden === true || ext.show === false) return false;
        const R = indicator && indicator.result; if (!Array.isArray(R) || !R.length) return false;
        const { from, to } = U.visible(R, visibleRange);
        const X = i => xAxis.convertToPixel(i), Y = v => yAxis.convertToPixel(v);
        ctx.save();
        U.drawLine(ctx, R, 'ma', from, to, X, Y, ext.color || '#ffd600', Math.max(1, Number(ext.line_width) || 1));
        if (ext.show_cross) {
          for (let i = from; i <= to; i++) {
            const r = R[i], b = kLineDataList[i]; if (!r || !r.cross || !b) continue;
            const up = r.cross > 0, x = X(i), y = Y(up ? b.low : b.high) + (up ? 6 : -6), s = 5;
            ctx.fillStyle = up ? '#2962ff' : '#ef5350';
            ctx.beginPath(); ctx.moveTo(x, y);
            ctx.lineTo(x - s, y + (up ? 1 : -1) * s * 1.6); ctx.lineTo(x + s, y + (up ? 1 : -1) * s * 1.6);
            ctx.closePath(); ctx.fill();
          }
        }
        ctx.restore();
        return false;
      },
    };
  }
  ops = U.instanceOps({ klcName: KLC_NAME, calcKeys: ['length', 'ma_type'], defaults: DEFAULT_PARAMS, buildTemplate });

  const api = { type: 'ma', name: 'MA', defaultParams: { ...DEFAULT_PARAMS }, paramSchema: PARAM_SCHEMA,
    add: ops.add, remove: ops.remove, applyParams: ops.applyParams, compute };
  if (typeof klinecharts !== 'undefined') api.klineTemplate = buildTemplate();
  if (typeof window !== 'undefined') window.MAIndicator = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
