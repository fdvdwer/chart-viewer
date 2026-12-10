/* ============================================================================
 * _band_util.js — shared helpers for the line/band overlay indicators
 * (ma.js, keltner.js, bollinger.js). Pure math + canvas drawing + the
 * per-instance add/remove/applyParams boilerplate. Loaded before them.
 * ========================================================================== */
(function () {
  // index of the first replay placeholder (= number of real bars)
  function realLength(bars) {
    for (let i = 0; i < bars.length; i++) if (bars[i]._placeholder) return i;
    return bars.length;
  }
  function sma(bars, n, N) {
    const out = new Array(bars.length).fill(null); let s = 0;
    for (let i = 0; i < N; i++) {
      s += bars[i].close; if (i >= n) s -= bars[i - n].close;
      if (i >= n - 1) out[i] = s / n;
    }
    return out;
  }
  function ema(bars, n, N) {
    const out = new Array(bars.length).fill(null), a = 2 / (n + 1); let e = null;
    for (let i = 0; i < N; i++) { e = e == null ? bars[i].close : e + a * (bars[i].close - e); if (i >= n - 1) out[i] = e; }
    return out;
  }
  // population σ of close over n bars
  function stdev(bars, n, N) {
    const out = new Array(bars.length).fill(null); let s = 0, s2 = 0;
    for (let i = 0; i < N; i++) {
      const c = bars[i].close; s += c; s2 += c * c;
      if (i >= n) { const o = bars[i - n].close; s -= o; s2 -= o * o; }
      if (i >= n - 1) { const m = s / n; out[i] = Math.sqrt(Math.max(0, s2 / n - m * m)); }
    }
    return out;
  }
  // ATR, Wilder RMA seeded with the SMA of the first n true ranges
  function atr(bars, n, N) {
    const out = new Array(bars.length).fill(null); let a = null, seed = 0;
    for (let i = 0; i < N; i++) {
      const b = bars[i];
      const tr = i ? Math.max(b.high, bars[i - 1].close) - Math.min(b.low, bars[i - 1].close) : b.high - b.low;
      if (i < n) { seed += tr; if (i === n - 1) a = seed / n; } else a = (a * (n - 1) + tr) / n;
      if (a != null) out[i] = a;
    }
    return out;
  }

  function rgba(hex, alpha) {
    const m = /^#([0-9a-fA-F]{6})$/.exec(hex || '');
    if (!m) return hex;
    const v = parseInt(m[1], 16);
    return `rgba(${(v >> 16) & 255}, ${(v >> 8) & 255}, ${v & 255}, ${alpha})`;
  }
  function visible(R, visibleRange) {
    const from = Math.max(0, (visibleRange.realFrom != null ? visibleRange.realFrom : visibleRange.from) - 1);
    const to = Math.min(R.length - 1, (visibleRange.realTo != null ? visibleRange.realTo : visibleRange.to) + 1);
    return { from, to };
  }
  function drawLine(ctx, R, key, from, to, X, Y, color, width, dash) {
    ctx.strokeStyle = color; ctx.lineWidth = width; ctx.setLineDash(dash || []);
    ctx.beginPath(); let on = false;
    for (let i = from; i <= to; i++) {
      const r = R[i]; const v = r && r[key];
      if (v == null) { on = false; continue; }
      const x = X(i), y = Y(v);
      if (!on) { ctx.moveTo(x, y); on = true; } else ctx.lineTo(x, y);
    }
    ctx.stroke(); ctx.setLineDash([]);
  }
  function drawBand(ctx, R, up, dn, from, to, X, Y, fill) {
    ctx.fillStyle = fill;
    let i = from;
    while (i <= to) {
      while (i <= to && !(R[i] && R[i][up] != null)) i++;
      const s = i;
      while (i <= to && R[i] && R[i][up] != null) i++;
      const e = i - 1;
      if (e <= s) continue;
      ctx.beginPath();
      for (let j = s; j <= e; j++) { const x = X(j), y = Y(R[j][up]); j === s ? ctx.moveTo(x, y) : ctx.lineTo(x, y); }
      for (let j = e; j >= s; j--) ctx.lineTo(X(j), Y(R[j][dn]));
      ctx.closePath(); ctx.fill();
    }
  }

  /** Per-instance boilerplate. spec: { klcName, calcKeys, defaults, buildTemplate } */
  function instanceOps(spec) {
    const registered = new Set();
    const nameFor = id => (id ? `${spec.klcName}__${id}` : spec.klcName);
    const calcParams = p => spec.calcKeys.map(k => p[k]);
    const ext = p => { const o = {}; for (const k of Object.keys(spec.defaults)) if (!spec.calcKeys.includes(k)) o[k] = p[k]; return o; };
    function ensure(name) {
      if (registered.has(name)) return;
      const tpl = spec.buildTemplate(); tpl.name = name;
      try { klinecharts.registerIndicator(tpl); } catch (e) { /* re-register overwrites */ }
      registered.add(name);
    }
    return {
      calcParams, ext,
      cfgFromCalc: cp => { const o = {}; spec.calcKeys.forEach((k, i) => { if (cp && cp[i] != null) o[k] = cp[i]; }); return o; },
      add(chart, params, instanceId) {
        const name = nameFor(instanceId); ensure(name);
        const p = { ...spec.defaults, ...(params || {}) };
        chart.createIndicator({ name, calcParams: calcParams(p), extendData: ext(p) }, true, { id: 'candle_pane' });
        return name;
      },
      remove(chart, handle) {
        try { chart.removeIndicator('candle_pane', handle || spec.klcName); } catch (e) { /* ignore */ }
      },
      applyParams(chart, handle, params, visibleFlag) {
        const p = { ...spec.defaults, ...(params || {}) };
        const e = ext(p); if (visibleFlag === false) e.hidden = true;
        try { chart.overrideIndicator({ name: handle || spec.klcName, calcParams: calcParams(p), extendData: e }, 'candle_pane'); } catch (x) { /* ignore */ }
      },
    };
  }

  const api = { realLength, sma, ema, stdev, atr, rgba, visible, drawLine, drawBand, instanceOps };
  if (typeof window !== 'undefined') window.BandUtil = api;
  if (typeof module !== 'undefined') module.exports = api;
})();
