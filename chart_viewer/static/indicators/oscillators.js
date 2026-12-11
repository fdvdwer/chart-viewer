/* ============================================================================
 * oscillators.js — RSI, KD, CCI (each its own sub-pane indicator).
 *
 *   RSI  Wilder RSI of close.                         levels 70 / 50 / 30
 *   KD   台灣 KD: RSV = (C − LLn) / (HHn − LLn) × 100,
 *        K = K₋₁·(s−1)/s + RSV/s,  D = D₋₁·(s−1)/s + K/s  (start 50)
 *                                                     levels 80 / 20
 *        optional dots where K crosses D (黃金 / 死亡交叉)
 *   CCI  (TP − SMA(TP)) / (0.015 × mean deviation), TP = (H+L+C)/3
 *                                                     levels ±100
 * Causal; stops at the first replay placeholder, so in replay the forming
 * bar only uses what has been played.
 * ========================================================================== */
(function () {
  const t = (k, fb) => (window.I18n && window.I18n.t && window.I18n.t(k) !== k ? window.I18n.t(k) : fb);
  const MUTED = '#9598a1';
  function realLen(bars) { for (let i = 0; i < bars.length; i++) if (bars[i]._placeholder) return i; return bars.length; }
  function rgba(hex, a) {
    const m = /^#([0-9a-fA-F]{6})$/.exec(hex || ''); if (!m) return hex;
    const v = parseInt(m[1], 16); return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
  }

  // ---- calculations ----------------------------------------------------------
  function rsi(bars, n) {
    const N = realLen(bars), out = bars.map(() => ({}));
    let up = 0, dn = 0;
    for (let i = 1; i < N; i++) {
      const d = bars[i].close - bars[i - 1].close, u = d > 0 ? d : 0, w = d < 0 ? -d : 0;
      if (i <= n) { up += u; dn += w; if (i < n) continue; up /= n; dn /= n; }
      else { up = (up * (n - 1) + u) / n; dn = (dn * (n - 1) + w) / n; }
      out[i] = { v: dn === 0 ? (up === 0 ? 50 : 100) : 100 - 100 / (1 + up / dn) };
    }
    return out;
  }
  function kd(bars, n, ks, ds) {
    const N = realLen(bars), out = bars.map(() => ({}));
    let K = 50, D = 50;
    for (let i = 0; i < N; i++) {
      if (i < n - 1) continue;
      let hh = -Infinity, ll = Infinity;
      for (let j = i - n + 1; j <= i; j++) { if (bars[j].high > hh) hh = bars[j].high; if (bars[j].low < ll) ll = bars[j].low; }
      const rsv = hh === ll ? 50 : (bars[i].close - ll) / (hh - ll) * 100;
      const pK = K, pD = D;
      K = K * (ks - 1) / ks + rsv / ks;
      D = D * (ds - 1) / ds + K / ds;
      const prev = out[i - 1];
      let cross = 0;
      if (prev && prev.k != null) {
        if (pK <= pD && K > D) cross = 1; else if (pK >= pD && K < D) cross = -1;
      }
      out[i] = { k: K, d: D, rsv, cross };
    }
    return out;
  }
  function cci(bars, n) {
    const N = realLen(bars), out = bars.map(() => ({}));
    const tp = new Array(N);
    for (let i = 0; i < N; i++) tp[i] = (bars[i].high + bars[i].low + bars[i].close) / 3;
    let sum = 0;
    for (let i = 0; i < N; i++) {
      sum += tp[i]; if (i >= n) sum -= tp[i - n];
      if (i < n - 1) continue;
      const m = sum / n;
      let md = 0; for (let j = i - n + 1; j <= i; j++) md += Math.abs(tp[j] - m);
      md /= n;
      out[i] = { v: md === 0 ? 0 : (tp[i] - m) / (0.015 * md) };
    }
    return out;
  }

  // ---- shared drawing of guide levels ------------------------------------------
  function drawLevels(ctx, ext, levels, visibleRange, xAxis, yAxis, bands) {
    const from = visibleRange.from, to = visibleRange.to;
    const xa = xAxis.convertToPixel(from) - 20, xb = xAxis.convertToPixel(to) + 20;
    const Y = v => yAxis.convertToPixel(v);
    // shaded zone between the two outer levels
    if (bands && ext.show_band !== false) {
      ctx.fillStyle = rgba(ext.band_color || '#7e57c2', 0.08);
      const y1 = Y(bands[0]), y2 = Y(bands[1]);
      ctx.fillRect(xa, Math.min(y1, y2), xb - xa, Math.abs(y2 - y1));
    }
    ctx.lineWidth = 1;
    for (const lv of levels) {
      ctx.strokeStyle = lv.mid ? 'rgba(149,152,161,0.25)' : 'rgba(149,152,161,0.5)';
      ctx.setLineDash(lv.mid ? [2, 4] : [4, 3]);
      const y = Math.round(Y(lv.v)) + 0.5;
      ctx.beginPath(); ctx.moveTo(xa, y); ctx.lineTo(xb, y); ctx.stroke();
    }
    ctx.setLineDash([]);
  }

  // ---- generic sub-pane module factory -------------------------------------------
  function makeModule(spec) {
    let _instances = [];
    function add(chart, params) {
      const p = { ...spec.defaults, ...(params || {}) };
      const paneId = chart.createIndicator({ name: spec.klcName, calcParams: spec.calcParams(p), extendData: { ...p } }, false, { height: 90 });
      _instances.push({ chart, paneId, params: p });
      return paneId;
    }
    function remove(chart, paneId) {
      _instances = _instances.filter(x => !(x.chart === chart && x.paneId === paneId));
      try { chart.removeIndicator(paneId, spec.klcName); } catch (e) { /* ignore */ }
    }
    function applyParams(chart, paneId, params, visible) {
      const p = { ...spec.defaults, ...(params || {}) };
      const inst = _instances.find(x => x.chart === chart && x.paneId === paneId);
      if (inst) inst.params = p;
      try {
        chart.overrideIndicator({ name: spec.klcName, calcParams: spec.calcParams(p),
          extendData: { ...p, hidden: visible === false } }, paneId);
      } catch (e) { /* ignore */ }
    }
    const api = { type: spec.type, name: spec.name, defaultParams: { ...spec.defaults }, paramSchema: spec.schema,
      add, remove, applyParams, _calc: spec.compute };
    if (typeof klinecharts !== 'undefined') api.klineTemplate = spec.template();
    return api;
  }
  const lineStyle = (key, widthKey) => (data, indicator) => {
    const e = (indicator && indicator.extendData) || {};
    return { color: e.hidden ? 'rgba(0,0,0,0)' : e[key], size: Math.max(1, Number(e[widthKey]) || 1) };
  };
  const pinFigs = [   // invisible: pin the y-axis to 0..100
    { key: 'top', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) },
    { key: 'bot', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) },
  ];

  // ---- RSI ---------------------------------------------------------------------
  const RSI_DEF = { length: 14, upper: 70, lower: 30, color: '#7e57c2', line_width: 1, show_band: true, band_color: '#7e57c2' };
  const RSI = makeModule({
    type: 'rsi', name: 'RSI', klcName: 'OscRSI', defaults: RSI_DEF,
    schema: [
      { type: 'section', label: '計算' },
      { key: 'length', label: '週期', type: 'int', min: 2, max: 500, default: 14 },
      { type: 'section', label: '水平線' },
      { key: 'upper', label: '超買', type: 'number', min: 50, max: 100, default: 70 },
      { key: 'lower', label: '超賣', type: 'number', min: 0, max: 50, default: 30 },
      { key: 'show_band', label: '超買超賣之間塗色', type: 'bool', default: true },
      { key: 'band_color', label: '塗色顏色', type: 'color', default: '#7e57c2' },
      { type: 'section', label: '顯示' },
      { key: 'color', label: 'RSI 顏色', type: 'color', default: '#7e57c2' },
      { key: 'line_width', label: '線寬', type: 'int', min: 1, max: 5, default: 1 },
    ],
    calcParams: p => [Number(p.length) || 14],
    compute: (bars, p) => rsi(bars, p.length),
    template: () => ({
      name: 'OscRSI', shortName: 'RSI', calcParams: [14], precision: 2,
      figures: [{ key: 'v', title: 'RSI: ', type: 'line', styles: lineStyle('color', 'line_width') }, ...pinFigs],
      calc(dataList, ind) {
        const n = (ind && ind.calcParams && ind.calcParams[0]) || 14;
        return rsi(dataList, n).map(r => (r.v == null ? {} : { v: r.v, top: 100, bot: 0 }));
      },
      createTooltipDataSource({ indicator, crosshair }) {
        const e = indicator.extendData || {}, r = indicator.result && indicator.result[crosshair && crosshair.dataIndex];
        const values = r && r.v != null ? [{ title: { text: 'RSI ', color: MUTED }, value: { text: r.v.toFixed(2), color: e.color || RSI_DEF.color } }] : [];
        return { name: 'RSI', calcParamsText: `(${indicator.calcParams[0]})`, values, icons: [] };
      },
      draw({ ctx, indicator, visibleRange, xAxis, yAxis }) {
        const e = indicator.extendData || {};
        if (e.hidden) return true;
        const up = Number(e.upper) || 70, lo = Number(e.lower) || 30;
        ctx.save(); drawLevels(ctx, e, [{ v: up }, { v: 50, mid: true }, { v: lo }], visibleRange, xAxis, yAxis, [up, lo]); ctx.restore();
        return false;
      },
    }),
  });

  // ---- KD ------------------------------------------------------------------------
  const KD_DEF = { length: 9, k_smooth: 3, d_smooth: 3, upper: 80, lower: 20,
    k_color: '#2962ff', d_color: '#ff9800', line_width: 1, show_cross: true, show_band: false, band_color: '#7e57c2' };
  const KD = makeModule({
    type: 'kd', name: 'KD', klcName: 'OscKD', defaults: KD_DEF,
    schema: [
      { type: 'section', label: '計算' },
      { key: 'length', label: 'RSV 週期', type: 'int', min: 2, max: 500, default: 9 },
      { key: 'k_smooth', label: 'K 平滑', type: 'int', min: 1, max: 50, default: 3 },
      { key: 'd_smooth', label: 'D 平滑', type: 'int', min: 1, max: 50, default: 3 },
      { type: 'section', label: '水平線' },
      { key: 'upper', label: '超買', type: 'number', min: 50, max: 100, default: 80 },
      { key: 'lower', label: '超賣', type: 'number', min: 0, max: 50, default: 20 },
      { key: 'show_band', label: '超買超賣之間塗色', type: 'bool', default: false },
      { key: 'band_color', label: '塗色顏色', type: 'color', default: '#7e57c2' },
      { type: 'section', label: '顯示' },
      { key: 'k_color', label: 'K 顏色', type: 'color', default: '#2962ff' },
      { key: 'd_color', label: 'D 顏色', type: 'color', default: '#ff9800' },
      { key: 'line_width', label: '線寬', type: 'int', min: 1, max: 5, default: 1 },
      { key: 'show_cross', label: '黃金 / 死亡交叉標記', type: 'bool', default: true },
    ],
    calcParams: p => [Number(p.length) || 9, Number(p.k_smooth) || 3, Number(p.d_smooth) || 3],
    compute: (bars, p) => kd(bars, p.length, p.k_smooth, p.d_smooth),
    template: () => ({
      name: 'OscKD', shortName: 'KD', calcParams: [9, 3, 3], precision: 2,
      figures: [
        { key: 'k', title: 'K: ', type: 'line', styles: lineStyle('k_color', 'line_width') },
        { key: 'd', title: 'D: ', type: 'line', styles: lineStyle('d_color', 'line_width') },
        ...pinFigs,
      ],
      calc(dataList, ind) {
        const c = (ind && ind.calcParams) || [9, 3, 3];
        return kd(dataList, c[0], c[1], c[2]).map(r => (r.k == null ? {} : { ...r, top: 100, bot: 0 }));
      },
      createTooltipDataSource({ indicator, crosshair }) {
        const e = indicator.extendData || {}, r = indicator.result && indicator.result[crosshair && crosshair.dataIndex];
        const values = r && r.k != null ? [
          { title: { text: 'K ', color: MUTED }, value: { text: r.k.toFixed(2), color: e.k_color || KD_DEF.k_color } },
          { title: { text: 'D ', color: MUTED }, value: { text: r.d.toFixed(2), color: e.d_color || KD_DEF.d_color } },
          ...(r.cross ? [{ title: '', value: { text: r.cross > 0 ? t('osc.goldenCross', '黃金交叉') : t('osc.deathCross', '死亡交叉'),
            color: r.cross > 0 ? '#26a69a' : '#ef5350' } }] : []),
        ] : [];
        return { name: 'KD', calcParamsText: `(${indicator.calcParams.join(',')})`, values, icons: [] };
      },
      draw({ ctx, indicator, visibleRange, xAxis, yAxis }) {
        const e = indicator.extendData || {};
        if (e.hidden) return true;
        const up = Number(e.upper) || 80, lo = Number(e.lower) || 20;
        ctx.save();
        drawLevels(ctx, e, [{ v: up }, { v: 50, mid: true }, { v: lo }], visibleRange, xAxis, yAxis, [up, lo]);
        if (e.show_cross !== false) {
          const R = indicator.result || [];
          for (let i = visibleRange.from; i <= visibleRange.to; i++) {
            const r = R[i]; if (!r || !r.cross) continue;
            ctx.fillStyle = r.cross > 0 ? '#26a69a' : '#ef5350';
            ctx.beginPath(); ctx.arc(xAxis.convertToPixel(i), yAxis.convertToPixel(r.k), 3, 0, Math.PI * 2); ctx.fill();
          }
        }
        ctx.restore();
        return false;
      },
    }),
  });

  // ---- CCI ---------------------------------------------------------------------
  const CCI_DEF = { length: 20, upper: 100, lower: -100, color: '#26c6da', line_width: 1, show_band: true, band_color: '#26c6da' };
  const CCI = makeModule({
    type: 'cci', name: 'CCI', klcName: 'OscCCI', defaults: CCI_DEF,
    schema: [
      { type: 'section', label: '計算' },
      { key: 'length', label: '週期', type: 'int', min: 2, max: 500, default: 20 },
      { type: 'section', label: '水平線' },
      { key: 'upper', label: '上線', type: 'number', min: 0, max: 500, default: 100 },
      { key: 'lower', label: '下線', type: 'number', min: -500, max: 0, default: -100 },
      { key: 'show_band', label: '上下線之間塗色', type: 'bool', default: true },
      { key: 'band_color', label: '塗色顏色', type: 'color', default: '#26c6da' },
      { type: 'section', label: '顯示' },
      { key: 'color', label: 'CCI 顏色', type: 'color', default: '#26c6da' },
      { key: 'line_width', label: '線寬', type: 'int', min: 1, max: 5, default: 1 },
    ],
    calcParams: p => [Number(p.length) || 20],
    compute: (bars, p) => cci(bars, p.length),
    template: () => ({
      name: 'OscCCI', shortName: 'CCI', calcParams: [20], precision: 2,
      figures: [{ key: 'v', title: 'CCI: ', type: 'line', styles: lineStyle('color', 'line_width') }],
      calc(dataList, ind) { return cci(dataList, (ind && ind.calcParams && ind.calcParams[0]) || 20); },
      createTooltipDataSource({ indicator, crosshair }) {
        const e = indicator.extendData || {}, r = indicator.result && indicator.result[crosshair && crosshair.dataIndex];
        const values = r && r.v != null ? [{ title: { text: 'CCI ', color: MUTED }, value: { text: r.v.toFixed(2), color: e.color || CCI_DEF.color } }] : [];
        return { name: 'CCI', calcParamsText: `(${indicator.calcParams[0]})`, values, icons: [] };
      },
      draw({ ctx, indicator, visibleRange, xAxis, yAxis }) {
        const e = indicator.extendData || {};
        if (e.hidden) return true;
        const up = e.upper != null ? Number(e.upper) : 100, lo = e.lower != null ? Number(e.lower) : -100;
        ctx.save(); drawLevels(ctx, e, [{ v: up }, { v: 0, mid: true }, { v: lo }], visibleRange, xAxis, yAxis, [up, lo]); ctx.restore();
        return false;
      },
    }),
  });

  if (typeof window !== 'undefined') {
    window.RSIIndicator = RSI; window.KDIndicator = KD; window.CCIIndicator = CCI;
  }
  if (typeof module !== 'undefined') module.exports = { rsi, kd, cci };
})();
