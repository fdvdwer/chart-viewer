/* ============================================================================
 * breakout_slope.js — 突破斜率: how steeply price runs away from the bar that
 * crossed the moving average, re-measured on every bar after it.
 *
 *   anchor bar a  = the bar whose close crossed the MA (up → long run,
 *                   down → short run); a new cross starts a new run.
 *   slope(k)      = (P[a+k] − anchor) / k        points per bar
 *                   P = high (long) / low (short), or close
 *                   anchor = close[a], MA[a], or low[a] / high[a]
 *   ATR unit      = slope / ATR[a]   (ATR fixed at the anchor so one run
 *                   keeps one scale and the shape is not distorted)
 *
 * Sub pane: one column per bar = the slope from the anchor to that bar.
 *   bright = slope at its steepest so far in this run, faded = below it
 *   (the run is slowing down). Line = the MA's own slope, same unit.
 * Main pane (optional): the fan — dashed rays from the anchor to each bar of
 *   the latest run, the steepest ray highlighted.
 * Pure client-side from the chart's own bars; in replay the forming bar only
 * uses what has been played.
 * ========================================================================== */
(function () {
  const KLC_NAME = 'BreakoutSlope';
  const FAN_NAME = 'BreakoutSlopeFan';
  const TYPE = 'breakout_slope';
  const DEFAULT_PARAMS = {
    ma_type: 'sma', ma_len: 20, anchor: 'close', end: 'extreme', atr_len: 14, unit: 'atr',
    fan: true, up_color: '#26a69a', dn_color: '#ef5350', ma_color: '#f5c242',
    fan_cur_color: '#2962ff', fan_peak_color: '#ff9800', fan_old_color: '#787b86',
  };
  const PARAM_SCHEMA = [
    { type: 'section', label: '均線（突破判定）' },
    { key: 'ma_type', label: '均線種類', type: 'enum', default: 'sma', options: [
      { value: 'sma', label: 'SMA' }, { value: 'ema', label: 'EMA' }] },
    { key: 'ma_len', label: '均線週期', type: 'int', min: 2, max: 500, default: 20 },
    { type: 'section', label: '斜率' },
    { key: 'anchor', label: '起點價格', type: 'enum', default: 'close', options: [
      { value: 'close',   label: '突破那根的收盤價' },
      { value: 'ma',      label: '突破那根的均線值' },
      { value: 'extreme', label: '突破那根的低點（空方：高點）' }] },
    { key: 'end', label: '終點價格', type: 'enum', default: 'extreme', options: [
      { value: 'extreme', label: '最高價（空方：最低價）' },
      { value: 'close',   label: '收盤價' }] },
    { key: 'unit', label: '單位', type: 'enum', default: 'atr', options: [
      { value: 'atr', label: '每根幾個 ATR' }, { value: 'pts', label: '每根幾點' }] },
    { key: 'atr_len', label: 'ATR 週期', type: 'int', min: 1, max: 200, default: 14 },
    { type: 'section', label: '顯示' },
    { key: 'fan', label: '主圖畫扇形線（最新一段）', type: 'bool', default: true },
    { key: 'up_color', label: '多方顏色', type: 'color', default: '#26a69a' },
    { key: 'dn_color', label: '空方顏色', type: 'color', default: '#ef5350' },
    { key: 'ma_color', label: '均線斜率顏色', type: 'color', default: '#f5c242' },
    { type: 'section', label: '扇形線顏色' },
    { key: 'fan_cur_color',  label: '目前這根', type: 'color', default: '#2962ff' },
    { key: 'fan_peak_color', label: '最陡那根', type: 'color', default: '#ff9800' },
    { key: 'fan_old_color',  label: '之前的', type: 'color', default: '#787b86' },
  ];
  const t = (k, fb) => (window.I18n && window.I18n.t && window.I18n.t(k) !== k ? window.I18n.t(k) : fb);
  const MUTED = '#9598a1';

  // calcParams carry every input so a param change triggers KLineChart's recalc.
  const MA_T = ['sma', 'ema'], ANC = ['close', 'ma', 'extreme'], END = ['extreme', 'close'], UNIT = ['atr', 'pts'];
  function calcParamsOf(p) {
    return [Number(p.ma_len) || 20, Number(p.atr_len) || 14,
      Math.max(0, MA_T.indexOf(p.ma_type)), Math.max(0, ANC.indexOf(p.anchor)),
      Math.max(0, END.indexOf(p.end)), Math.max(0, UNIT.indexOf(p.unit))];
  }
  function optsOf(cp) {
    cp = cp || calcParamsOf(DEFAULT_PARAMS);
    return { maLen: cp[0], atrLen: cp[1], maType: MA_T[cp[2]] || 'sma', anchor: ANC[cp[3]] || 'close',
      end: END[cp[4]] || 'extreme', unit: UNIT[cp[5]] || 'atr' };
  }
  function rgba(hex, a) {
    const m = /^#([0-9a-fA-F]{6})$/.exec(hex || ''); if (!m) return hex;
    const v = parseInt(m[1], 16); return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
  }

  /** Per-bar result: { ma, side, a (anchor idx), k, anchorP, endP, pts, val,
   *  peak (steepest |val| so far in run), isPeak, maSlope }. Placeholders → {}. */
  function compute(bars, o) {
    let N = bars.length;
    for (let i = 0; i < bars.length; i++) if (bars[i]._placeholder) { N = i; break; }
    const out = new Array(bars.length);
    for (let i = N; i < bars.length; i++) out[i] = {};
    // MA
    const ma = new Array(N).fill(null);
    if (o.maType === 'ema') {
      const k = 2 / (o.maLen + 1); let e = null, sum = 0;
      for (let i = 0; i < N; i++) {
        const c = bars[i].close;
        if (i < o.maLen) { sum += c; if (i === o.maLen - 1) { e = sum / o.maLen; ma[i] = e; } continue; }
        e = c * k + e * (1 - k); ma[i] = e;
      }
    } else {
      let sum = 0;
      for (let i = 0; i < N; i++) {
        sum += bars[i].close; if (i >= o.maLen) sum -= bars[i - o.maLen].close;
        if (i >= o.maLen - 1) ma[i] = sum / o.maLen;
      }
    }
    // ATR (Wilder)
    const atr = new Array(N).fill(null);
    let tr = 0, a0 = null;
    for (let i = 0; i < N; i++) {
      const b = bars[i], pc = i ? bars[i - 1].close : b.close;
      const r = Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
      if (i < o.atrLen) { tr += r; if (i === o.atrLen - 1) { a0 = tr / o.atrLen; atr[i] = a0; } continue; }
      a0 = (a0 * (o.atrLen - 1) + r) / o.atrLen; atr[i] = a0;
    }
    let side = 0, a = -1, anchorP = null, scale = 1, peak = 0;
    for (let i = 0; i < N; i++) {
      const b = bars[i], m = ma[i];
      const r = { ma: m, side: 0, a: -1, k: 0, anchorP: null, endP: null, pts: null, val: null, peak: null, isPeak: false, maSlope: null };
      if (m != null) {
        const s = b.close > m ? 1 : b.close < m ? -1 : side;
        if (s !== 0 && s !== side && side !== 0) {          // a cross: new run
          a = i; peak = 0;
          anchorP = o.anchor === 'ma' ? m : o.anchor === 'extreme' ? (s > 0 ? b.low : b.high) : b.close;
          const at = atr[i] || atr[i - 1];
          scale = o.unit === 'atr' && at > 0 ? at : 1;
        }
        side = s;
        if (i > 0 && ma[i - 1] != null) {
          const sc = a >= 0 ? scale : (o.unit === 'atr' && atr[i] > 0 ? atr[i] : 1);
          r.maSlope = (m - ma[i - 1]) / sc;
        }
      }
      r.side = side;
      if (a >= 0 && side !== 0) {
        r.a = a; r.k = i - a; r.anchorP = anchorP;
        r.endP = o.end === 'close' ? b.close : (side > 0 ? b.high : b.low);
        if (r.k > 0) {
          r.pts = (r.endP - anchorP) / r.k;
          r.val = r.pts / scale;
          const mag = r.val * side;                          // + = running the right way
          if (mag >= peak) { peak = mag; r.isPeak = true; }
          r.peak = peak * side;
        }
      }
      out[i] = r;
    }
    return out;
  }

  // ---- sub pane --------------------------------------------------------------
  function buildTemplate() {
    return {
      name: KLC_NAME, shortName: 'BrkSlope',
      calcParams: calcParamsOf(DEFAULT_PARAMS),
      precision: 2,
      figures: [
        // invisible: lets KLineChart size the y-axis from the column values
        { key: 'val', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) },
        { key: 'maSlope', title: '', type: 'line',
          styles: (data, indicator) => ({ color: ((indicator && indicator.extendData) || {}).ma_color || DEFAULT_PARAMS.ma_color }) },
      ],
      calc(dataList, ind) { return compute(dataList, optsOf(ind && ind.calcParams)); },
      createTooltipDataSource({ kLineDataList, indicator, crosshair }) {
        const o = optsOf(indicator.calcParams);
        const name = t('brkslope.name', '突破斜率');
        const params = `(${o.maType.toUpperCase()} ${o.maLen})`;
        const i = crosshair && crosshair.dataIndex;
        const r = indicator.result && indicator.result[i];
        const values = [];
        if (r && r.a >= 0 && r.k > 0) {
          const ext = indicator.extendData || {};
          const col = r.side > 0 ? (ext.up_color || DEFAULT_PARAMS.up_color) : (ext.dn_color || DEFAULT_PARAMS.dn_color);
          const pctOfPeak = r.peak ? Math.round(r.val / r.peak * 100) : null;
          values.push(
            { title: { text: t('brkslope.bar', '第'), color: MUTED }, value: { text: `${r.k} ${t('brkslope.barUnit', '根')}`, color: MUTED } },
            { title: { text: t('brkslope.ptsPerBar', '每根 '), color: MUTED }, value: { text: `${r.pts.toFixed(1)}${t('tickres.pts', '點')}`, color: col } },
          );
          if (o.unit === 'atr') values.push({ title: { text: 'ATR ', color: MUTED }, value: { text: r.val.toFixed(2), color: col } });
          values.push(
            { title: { text: t('brkslope.ofPeak', '峰值 '), color: MUTED }, value: { text: pctOfPeak == null ? '—' : `${pctOfPeak}%`, color: r.isPeak ? col : MUTED } },
            { title: { text: t('brkslope.maSlope', '均線斜率 '), color: MUTED }, value: { text: r.maSlope == null ? '—' : r.maSlope.toFixed(o.unit === 'atr' ? 2 : 1), color: (indicator.extendData || {}).ma_color || DEFAULT_PARAMS.ma_color } },
          );
        } else if (r && r.a >= 0 && r.k === 0) {
          values.push({ title: '', value: { text: t('brkslope.crossBar', '突破 K 棒（起點）'), color: MUTED } });
        }
        return { name, calcParamsText: params, values, icons: [] };
      },
      draw({ ctx, kLineDataList, indicator, visibleRange, barSpace, xAxis, yAxis }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden === true) return true;
        const R = indicator.result || [];
        const bars = kLineDataList || [];
        const from = Math.max(0, visibleRange.realFrom != null ? visibleRange.realFrom : visibleRange.from);
        const to = Math.min(bars.length - 1, visibleRange.realTo != null ? visibleRange.realTo : visibleRange.to);
        const upC = ext.up_color || DEFAULT_PARAMS.up_color, dnC = ext.dn_color || DEFAULT_PARAMS.dn_color;
        const y0 = yAxis.convertToPixel(0);
        const w = Math.max(1, Math.floor(((barSpace && barSpace.gapBar) || 4) * 0.8));
        ctx.save();
        ctx.strokeStyle = 'rgba(149,152,161,0.35)'; ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(xAxis.convertToPixel(from) - 20, Math.round(y0) + 0.5);
        ctx.lineTo(xAxis.convertToPixel(to) + 20, Math.round(y0) + 0.5); ctx.stroke();
        for (let i = from; i <= to; i++) {
          const r = R[i]; if (!r || r.val == null) continue;
          const x = Math.round(xAxis.convertToPixel(i) - w / 2);
          const y = yAxis.convertToPixel(r.val);
          const base = r.side > 0 ? upC : dnC;
          // wrong-way slope (price back through the anchor) drawn hollow-ish
          const right = r.val * r.side > 0;
          ctx.fillStyle = rgba(base, !right ? 0.25 : r.isPeak ? 1 : 0.45);
          ctx.fillRect(x, Math.min(y, y0), w, Math.max(1, Math.abs(y0 - y)));
        }
        // anchor (cross) marks on the zero line
        for (let i = from; i <= to; i++) {
          const r = R[i]; if (!r || r.a !== i) continue;
          ctx.fillStyle = r.side > 0 ? upC : dnC;
          ctx.beginPath(); ctx.arc(xAxis.convertToPixel(i), y0, 2.5, 0, Math.PI * 2); ctx.fill();
        }
        ctx.restore();
        return false;   // let KLineChart draw the MA-slope line figure
      },
    };
  }

  // ---- main pane fan -----------------------------------------------------------
  function buildFanTemplate() {
    return {
      name: FAN_NAME, shortName: 'BrkSlopeFan', calcParams: calcParamsOf(DEFAULT_PARAMS), figures: [],
      styles: { tooltip: { showRule: 'none' } },
      calc(dataList, ind) { return compute(dataList, optsOf(ind && ind.calcParams)); },
      createTooltipDataSource() { return { name: '', calcParamsText: '', values: [], icons: [] }; },
      draw({ ctx, indicator, visibleRange, xAxis, yAxis }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden === true || ext.fan === false) return true;
        const R = indicator.result || [];
        const to = Math.min(R.length - 1, visibleRange.realTo != null ? visibleRange.realTo : visibleRange.to);
        let last = -1;
        for (let i = to; i >= 0; i--) if (R[i] && R[i].a >= 0) { last = i; break; }
        if (last < 0) return true;
        const a = R[last].a, side = R[last].side;
        let end = last;                                     // extend to the run's end if visible
        while (end + 1 < R.length && R[end + 1] && R[end + 1].a === a) end++;
        end = Math.min(end, to);
        const col = side > 0 ? (ext.up_color || DEFAULT_PARAMS.up_color) : (ext.dn_color || DEFAULT_PARAMS.dn_color);
        const curC = ext.fan_cur_color || DEFAULT_PARAMS.fan_cur_color;
        const pkC = ext.fan_peak_color || DEFAULT_PARAMS.fan_peak_color;
        const oldC = ext.fan_old_color || DEFAULT_PARAMS.fan_old_color;
        let peakI = -1, best = -Infinity;
        for (let i = a + 1; i <= end; i++) { const v = R[i].val * side; if (v > best) { best = v; peakI = i; } }
        const xa = xAxis.convertToPixel(a), ya = yAxis.convertToPixel(R[a].anchorP);
        ctx.save();
        ctx.lineWidth = 1;
        // Older rays: neutral gray, fading with age, so they don't blend into
        // the red/green candles. Peak and current ray drawn last, on top, in
        // their own colours.
        const ray = (i, color, width, dash) => {
          ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash);
          ctx.beginPath(); ctx.moveTo(xa, ya); ctx.lineTo(xAxis.convertToPixel(i), yAxis.convertToPixel(R[i].endP)); ctx.stroke();
        };
        const n = end - a;
        for (let i = a + 1; i < end; i++) {
          if (i === peakI) continue;
          const age = (end - i) / Math.max(1, n);              // 0 = newest, 1 = oldest
          ray(i, rgba(oldC, 0.55 - 0.4 * age), 1, [3, 3]);
        }
        if (peakI > a && peakI !== end) ray(peakI, rgba(pkC, 0.95), 1.5, []);
        if (end > a) ray(end, rgba(curC, 1), 2, []);
        ctx.setLineDash([]);
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(xa, ya, 3, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
        return true;
      },
    };
  }

  // ---- lifecycle ---------------------------------------------------------------
  let _instances = [];          // { chart, paneId, params }
  function extOf(p, hidden) {
    return { fan: p.fan !== false, up_color: p.up_color, dn_color: p.dn_color, ma_color: p.ma_color,
      fan_cur_color: p.fan_cur_color, fan_peak_color: p.fan_peak_color, fan_old_color: p.fan_old_color, hidden: !!hidden };
  }
  function add(chart, params) {
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    const cp = calcParamsOf(p);
    const paneId = chart.createIndicator({ name: KLC_NAME, calcParams: cp, extendData: extOf(p) }, false, { height: 90 });
    try { chart.createIndicator({ name: FAN_NAME, calcParams: cp, extendData: extOf(p) }, true, { id: 'candle_pane' }); } catch (e) { /* ignore */ }
    _instances.push({ chart, paneId, params: p });
    return paneId;
  }
  function remove(chart, paneId) {
    _instances = _instances.filter(x => !(x.chart === chart && x.paneId === paneId));
    try { chart.removeIndicator(paneId, KLC_NAME); } catch (e) { /* ignore */ }
    if (!_instances.some(x => x.chart === chart)) {
      try { chart.removeIndicator('candle_pane', FAN_NAME); } catch (e) { /* ignore */ }
    }
  }
  function applyParams(chart, paneId, params, visible) {
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    const inst = _instances.find(x => x.chart === chart && x.paneId === paneId);
    if (inst) inst.params = p;
    const cp = calcParamsOf(p), e = extOf(p, visible === false);
    try { chart.overrideIndicator({ name: KLC_NAME, calcParams: cp, extendData: e }, paneId); } catch (x) { /* ignore */ }
    try { chart.overrideIndicator({ name: FAN_NAME, calcParams: cp, extendData: e }, 'candle_pane'); } catch (x) { /* ignore */ }
  }

  const api = { type: TYPE, name: 'Breakout Slope', defaultParams: { ...DEFAULT_PARAMS }, paramSchema: PARAM_SCHEMA,
    add, remove, applyParams, _compute: compute, _opts: optsOf, _calcParamsOf: calcParamsOf };
  if (typeof klinecharts !== 'undefined') {
    api.klineTemplate = buildTemplate();
    try { klinecharts.registerIndicator(buildFanTemplate()); } catch (e) { /* ignore */ }
  }
  if (typeof window !== 'undefined') window.BreakoutSlopeIndicator = api;
})();
