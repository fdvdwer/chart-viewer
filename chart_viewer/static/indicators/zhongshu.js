/* ============================================================================
 * zhongshu.js — 中樞 (Chan-theory pivot zone) built on N Wave legs
 * ============================================================================
 * Each N Wave leg (consecutive alternating swing pivots — see n_wave.js; it is
 * a strength-adjustable 筆) is a "segment" for 中樞 purposes. The zone rules
 * follow Vespa314/chan.py (MIT) ZS/ZSList.py + ZS/ZS.py, ported to JS:
 *
 *   1. Three consecutive legs form a 中樞 when they share a price band:
 *        ZG (upper edge) = min of the three legs' highs
 *        ZD (lower edge) = max of the three legs' lows
 *      valid iff ZG > ZD.
 *   2. Each following leg that still overlaps [ZD, ZG] EXTENDS the zone. The
 *      band stays fixed at its formation value (chan.py doesn't recompute it
 *      on extension); GG / DD (peak_high / peak_low) track the extremes.
 *   3. The first leg that no longer overlaps LEAVES the zone; the search for
 *      the next one starts again from that leg.
 *   4. (optional) A new zone overlapping the previous one merges into it —
 *      band = union (chan.py do_combine, mode 'zs').
 *
 * Entry rule (the one place this deliberately differs from chan.py):
 * chan.py builds 中樞 INSIDE a 線段 and starts each from a leg AGAINST the
 * segment's direction. Without segments, three consecutive legs starting on
 * the wrong side of the trend ALWAYS overlap (up→pullback→up: the pullback
 * sits inside both neighbours), so every pullback would become a "中樞".
 * Default 'breakout' mode stands in for the segment: the leg ENTERING the
 * zone must make a new extreme (an up leg above the previous high pivot / a
 * down leg below the previous low pivot) — i.e. a with-trend leg — so the
 * zone forms only where price genuinely stalls after it. 'any' = chan.py's
 * plain over_seg behaviour (any three consecutive legs), for comparison.
 *
 * Levels: the legs come from the N Wave parameters (strength + min swing),
 * so one parameter set = one 級別; stack instances for nested levels.
 *
 * REPLAY SAFETY: legs come from NWaveIndicator's detector, which stops at the
 * first replay placeholder bar, so no future pivot is ever used. An 'open'
 * zone (no leaving leg yet) is drawn up to the last REAL bar, dashed.
 * ========================================================================== */

(function () {
  const TYPE_NAME = 'zhongshu';
  const KLC_NAME  = 'Zhongshu';

  // ---- Pure: alternating pivots → legs → 中樞 list ------------------------
  /** seq = [{barIdx, price, type:'high'|'low'}] strictly alternating (N Wave).
   *  opts.entry: 'breakout' (default) | 'any'; opts.combine: bool.
   *  Returns { legs, zs } — zs items:
   *    { zd, zg, dd, gg, beginLeg, endLeg, enterLeg, exitLeg,
   *      fromBar, toBar, open, merged } */
  function computeZhongshu(seq, opts) {
    const o = opts || {};
    const entry = o.entry === 'any' ? 'any' : 'breakout';
    const combine = o.combine !== false;
    const legs = [];
    for (let i = 0; i + 1 < (seq || []).length; i++) {
      const a = seq[i], b = seq[i + 1];
      legs.push({
        idx: i,
        fromBar: a.barIdx, toBar: b.barIdx,
        low: Math.min(a.price, b.price), high: Math.max(a.price, b.price),
        dir: b.price > a.price ? 'up' : 'down',
      });
    }
    // Does leg e make a new extreme vs. the previous pivot of the same type?
    // (No earlier pivot to compare → counts as a breakout.)
    const breaks = (e) => {
      if (e < 0) return false;
      const end = seq[e + 1], prevSame = seq[e - 1];
      if (!prevSame) return true;
      return end.type === 'high' ? end.price > prevSame.price : end.price < prevSame.price;
    };
    const overlaps = (leg, z) => leg.low < z.zg && leg.high > z.zd;

    const zs = [];
    let cur = null;
    let freeFrom = 1;          // the first leg can only ENTER a zone (chan.py: begin_bi.idx > 0)
    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i];
      if (cur) {
        if (overlaps(leg, cur)) {
          cur.endLeg = i;
          cur.toBar = leg.toBar;
          cur.gg = Math.max(cur.gg, leg.high);
          cur.dd = Math.min(cur.dd, leg.low);
          continue;
        }
        cur.exitLeg = i;       // this leg left the zone; it may start the next one
        cur.open = false;
        cur = null;
        freeFrom = i;
      }
      const s = i - 2;
      if (s < freeFrom) continue;
      if (entry === 'breakout' && !breaks(s - 1)) continue;
      const tri = [legs[s], legs[s + 1], legs[s + 2]];
      const zg = Math.min(tri[0].high, tri[1].high, tri[2].high);
      const zd = Math.max(tri[0].low, tri[1].low, tri[2].low);
      if (!(zg > zd)) continue;
      const z = {
        zd, zg,
        gg: Math.max(tri[0].high, tri[1].high, tri[2].high),
        dd: Math.min(tri[0].low, tri[1].low, tri[2].low),
        beginLeg: s, endLeg: i, enterLeg: s - 1, exitLeg: null,
        fromBar: tri[0].fromBar, toBar: tri[2].toBar,
        open: true, merged: 1,
      };
      const prev = zs[zs.length - 1];
      // Merge into the previous zone when the bands overlap (touching counts).
      if (combine && prev && !(z.zd > prev.zg || z.zg < prev.zd)) {
        prev.zd = Math.min(prev.zd, z.zd);
        prev.zg = Math.max(prev.zg, z.zg);
        prev.dd = Math.min(prev.dd, z.dd);
        prev.gg = Math.max(prev.gg, z.gg);
        prev.endLeg = z.endLeg;
        prev.toBar = z.toBar;
        prev.exitLeg = null;
        prev.open = true;
        prev.merged += 1;
        cur = prev;
      } else {
        zs.push(z);
        cur = z;
      }
    }
    return { legs, zs };
  }

  // ---- Defaults / schema ----
  const DEFAULT_PARAMS = {
    // Legs = N Wave with these parameters (same meaning as in N Wave).
    left_strength:    3,
    right_strength:   3,
    min_swing_amount: 0,
    swing_unit:       'absolute',
    // Zone rules
    entry_rule:       'breakout',
    combine:          true,
    // Display
    show:             true,
    box_color:        '#ab47bc',
    fill_opacity:     12,       // %
    border_width:     1,
    show_peak:        false,    // GG / DD dashed lines
    show_open:        true,     // extend the still-open zone to the last bar
    show_legs:        false,    // draw the N Wave legs it was built from
    legs_color:       '#ffeb3b',
  };

  const SWING_UNIT_OPTIONS = [
    { value: 'absolute', label: '價格點' },
    { value: 'pct',      label: '百分比 %' },
  ];
  const ENTRY_OPTIONS = [
    { value: 'breakout', label: '進入段創新高/新低（建議）' },
    { value: 'any',      label: '任意連續三段（chan.py 原始）' },
  ];

  const PARAM_SCHEMA = [
    { type: 'section', label: '笔（N Wave）' },
    { key: 'left_strength',  label: 'LeftStrength',  type: 'int', min: 1, max: 50, default: 3 },
    { key: 'right_strength', label: 'RightStrength', type: 'int', min: 1, max: 50, default: 3 },
    { key: 'min_swing_amount', label: '最小擺動', type: 'number', min: 0, default: 0 },
    { key: 'swing_unit',       label: '單位',     type: 'enum', options: SWING_UNIT_OPTIONS, default: 'absolute' },

    { type: 'section', label: '中樞規則' },
    { key: 'entry_rule', label: '成立條件',       type: 'enum', options: ENTRY_OPTIONS, default: 'breakout' },
    { key: 'combine',    label: '合併重疊中樞',   type: 'bool', default: true },

    { type: 'section', label: '顯示' },
    { key: 'show',         label: '顯示',            type: 'bool',  default: true },
    { key: 'box_color',    label: '顏色',            type: 'color', default: '#ab47bc' },
    { key: 'fill_opacity', label: '填色透明度 %',    type: 'int', min: 0, max: 100, default: 12 },
    { key: 'border_width', label: '框線寬度',        type: 'int', min: 0, max: 6, default: 1 },
    { key: 'show_peak',    label: '顯示最高/最低（GG/DD）', type: 'bool', default: false },
    { key: 'show_open',    label: '延伸進行中的中樞', type: 'bool', default: true },
    { key: 'show_legs',    label: '顯示笔（N Wave 連線）', type: 'bool', default: false },
    { key: 'legs_color',   label: '笔顏色',          type: 'color', default: '#ffeb3b' },
  ];

  function _rgba(hex, alpha) {
    const m = /^#([0-9a-fA-F]{6})$/.exec(hex || '');
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
  }

  // ---- KLineChart template ----
  function _buildKlineTemplate() {
    return {
      name: KLC_NAME,
      shortName: '中樞',
      calcParams: [
        DEFAULT_PARAMS.left_strength, DEFAULT_PARAMS.right_strength,
        DEFAULT_PARAMS.min_swing_amount, DEFAULT_PARAMS.swing_unit,
        DEFAULT_PARAMS.entry_rule, DEFAULT_PARAMS.combine ? 1 : 0,
      ],
      extendData: _paramsToExtend(DEFAULT_PARAMS),
      styles: { tooltip: { showRule: 'none' } },
      calc(dataList, indicator) {
        const p = (indicator && indicator.calcParams) || [];
        const NW = window.NWaveIndicator;
        const out = new Array(dataList.length).fill(null);
        if (!NW || !NW.detectAlternatingSequence || !out.length) return out;
        let seq = NW.detectAlternatingSequence(dataList, p[0] || 3, p[1] || 3);
        seq = NW.applyAmplitudeFilter(seq, Number(p[2]) || 0, p[3] || 'absolute');
        const res = computeZhongshu(seq, { entry: p[4], combine: !!p[5] });
        out[0] = { seq, zs: res.zs };
        return out;
      },
      draw({ ctx, kLineDataList, indicator, visibleRange, xAxis, yAxis }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden === true || ext.show === false) return false;
        const r0 = indicator && Array.isArray(indicator.result) && indicator.result[0];
        if (!r0) return false;
        const from = visibleRange.realFrom != null ? visibleRange.realFrom : visibleRange.from;
        const to   = visibleRange.realTo   != null ? visibleRange.realTo   : visibleRange.to;
        const xAt = (idx) => { try { return xAxis.convertToPixel(idx); } catch (e) { return NaN; } };
        const yAt = (v) => yAxis.convertToPixel(v);
        // Last REAL bar (replay pads the right side with placeholders).
        let lastReal = kLineDataList.length - 1;
        while (lastReal > 0 && kLineDataList[lastReal] && kLineDataList[lastReal]._placeholder) lastReal--;

        ctx.save();
        // The legs it was built from (optional).
        if (ext.show_legs && Array.isArray(r0.seq) && r0.seq.length > 1) {
          ctx.strokeStyle = ext.legs_color || '#ffeb3b';
          ctx.lineWidth = 1;
          ctx.setLineDash([]);
          ctx.beginPath();
          let started = false;
          for (let i = 0; i < r0.seq.length; i++) {
            const pt = r0.seq[i];
            if (pt.barIdx < from - 1 && i + 1 < r0.seq.length && r0.seq[i + 1].barIdx < from - 1) continue;
            if (pt.barIdx > to + 1) break;
            const x = xAt(pt.barIdx), y = yAt(pt.price);
            if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
            if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
          }
          if (started) ctx.stroke();
        }

        const color = ext.box_color || '#ab47bc';
        const fill = _rgba(color, Math.max(0, Math.min(100, Number(ext.fill_opacity) || 0)) / 100);
        const bw = Math.max(0, Number(ext.border_width) || 0);
        for (const z of r0.zs || []) {
          const endBar = (z.open && ext.show_open !== false) ? Math.max(z.toBar, lastReal) : z.toBar;
          if (endBar < from - 1 || z.fromBar > to + 1) continue;
          const x1 = xAt(z.fromBar), x2 = xAt(endBar);
          const yTop = yAt(z.zg), yBot = yAt(z.zd);
          if (![x1, x2, yTop, yBot].every(Number.isFinite)) continue;
          const left = Math.min(x1, x2), w = Math.abs(x2 - x1);
          const top = Math.min(yTop, yBot), h = Math.abs(yBot - yTop);
          ctx.fillStyle = fill;
          ctx.fillRect(left, top, w, h);
          if (bw > 0) {
            ctx.strokeStyle = color;
            ctx.lineWidth = bw;
            // Closed edges solid; the right edge of a still-open zone dashed.
            ctx.setLineDash([]);
            ctx.beginPath();
            ctx.moveTo(left + w, top); ctx.lineTo(left, top);
            ctx.lineTo(left, top + h); ctx.lineTo(left + w, top + h);
            ctx.stroke();
            ctx.setLineDash(z.open ? [4, 3] : []);
            ctx.beginPath();
            ctx.moveTo(left + w, top); ctx.lineTo(left + w, top + h);
            ctx.stroke();
          }
          if (ext.show_peak) {
            ctx.strokeStyle = _rgba(color, 0.7);
            ctx.lineWidth = 1;
            ctx.setLineDash([2, 3]);
            for (const v of [z.gg, z.dd]) {
              const y = yAt(v);
              if (!Number.isFinite(y)) continue;
              ctx.beginPath(); ctx.moveTo(left, y); ctx.lineTo(left + w, y); ctx.stroke();
            }
          }
        }
        ctx.restore();
        ctx.setLineDash([]);
        return false;
      },
    };
  }

  function _paramsToCalc(p) {
    return [p.left_strength, p.right_strength, p.min_swing_amount, p.swing_unit,
      p.entry_rule, p.combine ? 1 : 0];
  }
  function _paramsToExtend(p) {
    return {
      show: !!p.show, box_color: p.box_color, fill_opacity: p.fill_opacity,
      border_width: p.border_width, show_peak: !!p.show_peak, show_open: p.show_open !== false,
      show_legs: !!p.show_legs, legs_color: p.legs_color,
    };
  }

  // ---- Per-instance ops (one template clone per instance, so several
  //      levels can be stacked — same pattern as n_wave.js) ----
  const _registeredNames = new Set();
  function _klineNameFor(instanceId) {
    return instanceId ? `${KLC_NAME}__${instanceId}` : KLC_NAME;
  }
  function _ensureTemplate(klineName) {
    if (_registeredNames.has(klineName)) return;
    const tpl = _buildKlineTemplate();
    tpl.name = klineName;
    try { klinecharts.registerIndicator(tpl); } catch (e) { /* re-register overwrites */ }
    _registeredNames.add(klineName);
  }
  function add(chart, params, instanceId) {
    const klineName = _klineNameFor(instanceId);
    _ensureTemplate(klineName);
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    chart.createIndicator({
      name: klineName,
      calcParams: _paramsToCalc(p),
      extendData: _paramsToExtend(p),
    }, true, { id: 'candle_pane' });
    return klineName;
  }
  function remove(chart, handle) {
    try { chart.removeIndicator('candle_pane', handle || KLC_NAME); } catch (e) { /* ignore */ }
  }
  function applyParams(chart, handle, params, visible) {
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    const ext = _paramsToExtend(p);
    if (visible === false) ext.hidden = true;
    try {
      chart.overrideIndicator({
        name: handle || KLC_NAME,
        calcParams: _paramsToCalc(p),
        extendData: ext,
      }, 'candle_pane');
    } catch (e) { /* ignore */ }
  }

  window.ZhongshuIndicator = {
    type:          TYPE_NAME,
    name:          '中樞（N Wave 笔）',
    defaultParams: { ...DEFAULT_PARAMS },
    paramSchema:   PARAM_SCHEMA,
    klineTemplate: _buildKlineTemplate(),
    add,
    remove,
    applyParams,
    // Pure, for tests / console / future consumers.
    computeZhongshu,
  };
})();
