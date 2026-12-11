/* ============================================================================
 * tick_resistance.js — Tick Resistance: how much each bar was pushed back
 * while it formed, read from the tick (逐筆) prints inside it.
 *
 *   正阻力 pos_res = (high − lowest print after the high) / (high − open)
 *                    = how much of the up-push got taken back
 *   反阻力 neg_res = (highest print after the low − low) / (open − low)
 *   (None when the push is smaller than `th` points — no real attempt.)
 *
 * Sub-pane columns: 正阻力 up, 反阻力 down (%). Bright = pushed back ≥ 100%
 * (推上去被壓回來); gray = 拉扯 (≥ chop_legs zigzag swings of th points);
 * normal = clean push. The tooltip shows each push's size, seconds and
 * 外/內 volume.
 *
 * Stats come from POST /api/tick_bar_stats (server reads the tick files).
 * Replay: only prints already played count — the forming bar is requested
 * with `asof` = the replay clock, so it never sees the future; finished bars
 * are cached. Bars without tick files show nothing.
 * ========================================================================== */
(function () {
  const KLC_NAME = 'TickResistance';
  const TYPE = 'tick_resistance';
  const DEFAULT_PARAMS = {
    th: 10, chop_legs: 6, max_pct: 150,
    up_color: '#ef5350', dn_color: '#26a69a', chop_color: '#787b86',
  };
  const PARAM_SCHEMA = [
    { type: 'section', label: '計算' },
    { key: 'th',        label: '雜訊門檻（點）', type: 'number', min: 1, max: 500, default: 10 },
    { key: 'chop_legs', label: '拉扯：來回段數 ≥', type: 'int', min: 2, max: 100, default: 6 },
    { type: 'section', label: '顯示' },
    { key: 'max_pct',    label: '刻度上限 %', type: 'int', min: 100, max: 1000, default: 150 },
    { key: 'up_color',   label: '正阻力顏色', type: 'color', default: '#ef5350' },
    { key: 'dn_color',   label: '反阻力顏色', type: 'color', default: '#26a69a' },
    { key: 'chop_color', label: '拉扯顏色', type: 'color', default: '#787b86' },
  ];
  const t = (k, fb) => (window.I18n && window.I18n.t && window.I18n.t(k) !== k ? window.I18n.t(k) : fb);

  // ---- data cache --------------------------------------------------------
  // done:    key|ts        → stats (finished bars, fixed forever)
  // forming: key|ts        → { asof, stats }
  const done = new Map(), forming = new Map(), pending = new Set();
  let _instances = [];          // { chart, paneId, params }
  let _fetchTimer = null, _queue = new Map();   // reqKey -> {body, keys}

  function symKey() {
    const sym = (window.App && window.App.currentSymbol) || '';
    const ses = (window.Sessions && window.Sessions.param) ? (window.Sessions.param(sym) || '') : '';
    return { sym, ses, key: `${sym}@${ses}` };
  }
  function tfMsOf(bars, N) {
    let m = Infinity;
    for (let i = 1; i < Math.min(N, 400); i++) {
      const d = bars[i].timestamp - bars[i - 1].timestamp;
      if (d > 0 && d < m) m = d;
    }
    return Number.isFinite(m) ? m : 60000;
  }
  function realLen(bars) {
    for (let i = 0; i < bars.length; i++) if (bars[i]._placeholder) return i;
    return bars.length;
  }
  // Replay clock (exclusive): prints before it have been played.
  function replayAsof() {
    const R = window.Replay;
    if (!R || !R.active) return null;
    if (R.subTf === 'tick') {
      const last = R.subBars && R.subBars[R.cursorIdx - 1];
      return last ? last.timestamp + 1 : R.cursorTimestamp;
    }
    return R.cursorTimestamp;
  }

  function request(sk, tfMs, th, bars, asof, keys) {
    const body = { symbol: sk.sym, session: sk.ses || null, bars, tf_ms: tfMs, th };
    if (asof != null) body.asof = asof;
    const rk = `${sk.key}|${tfMs}|${th}|${asof == null ? '' : 'f' + bars[0]}`;
    _queue.set(rk, { body, keys, asof });
    if (!_fetchTimer) _fetchTimer = setTimeout(flush, 120);
  }
  async function flush() {
    _fetchTimer = null;
    const jobs = [..._queue.values()]; _queue.clear();
    await Promise.all(jobs.map(async ({ body, keys, asof }) => {
      try {
        const r = await fetch('/api/tick_bar_stats', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!r.ok) throw new Error(r.status);
        const res = await r.json();
        keys.forEach((k, i) => {
          if (asof == null) done.set(k, res[i] || false);
          else forming.set(k, { asof, stats: res[i] || false });
        });
      } catch (e) {
        if (asof == null) keys.forEach(k => done.set(k, false));
      } finally {
        keys.forEach(k => pending.delete(k + (asof == null ? '' : '|f')));
      }
    }));
    redrawAll();
  }
  function redrawAll() {
    _instances = _instances.filter(x => x.chart);
    for (const inst of _instances) {
      try {
        inst.chart.overrideIndicator({ name: KLC_NAME, extendData: { ...extOf(inst.params), _tick: Date.now(), hidden: inst.hidden } }, inst.paneId);
      } catch (e) { /* ignore */ }
    }
  }

  /** Stats for every bar in [from, to] (null = none yet); queues fetches. */
  function statsFor(bars, from, to, th) {
    const N = realLen(bars);
    const out = new Array(bars.length).fill(null);
    if (!N) return out;
    const sk = symKey(); if (!sk.sym) return out;
    const tfMs = tfMsOf(bars, N);
    const asof = replayAsof();
    const lo = Math.max(0, from - 30), hi = Math.min(N - 1, to + 30);
    const missTs = [], missKeys = [];
    for (let i = lo; i <= hi; i++) {
      const ts = bars[i].timestamp;
      const key = `${sk.key}|${tfMs}|${th}|${ts}`;
      const end = Math.min(ts + tfMs, i + 1 < bars.length && !bars[i + 1]._placeholder ? bars[i + 1].timestamp : Infinity);
      if (asof != null && ts >= asof) continue;                 // not started yet
      if (asof != null && end > asof) {                         // forming bar
        const f = forming.get(key);
        if (f) out[i] = f.stats || null;
        if ((!f || f.asof !== asof) && !pending.has(key + '|f')) {
          pending.add(key + '|f');
          request(sk, tfMs, th, [ts], asof, [key]);
        }
        continue;
      }
      if (done.has(key)) { out[i] = done.get(key) || null; continue; }
      if (!pending.has(key)) { pending.add(key); missTs.push(ts); missKeys.push(key); }
    }
    if (missTs.length) request(sk, tfMs, th, missTs, null, missKeys);
    return out;
  }

  // ---- KLineChart template -----------------------------------------------
  function extOf(p) {
    const o = {}; for (const k of Object.keys(DEFAULT_PARAMS)) if (k !== 'th') o[k] = p[k]; return o;
  }
  function kindOf(s, chopLegs) {
    if (!s) return null;
    if (s.legs >= chopLegs) return 'chop';
    return 'clean';
  }
  function rgba(hex, a) {
    const m = /^#([0-9a-fA-F]{6})$/.exec(hex || ''); if (!m) return hex;
    const v = parseInt(m[1], 16); return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
  }
  const fmtPct = v => (v == null ? '—' : `${Math.round(v * 100)}%`);
  function fmtLeg(push, leg) {
    if (!leg || !(push > 0)) return '—';
    return `${Math.round(push)}${t('tickres.pts', '點')} ${leg.secs.toFixed(1)}s ${t('tickres.buy', '外')}${leg.buy}/${t('tickres.sell', '內')}${leg.sell}`;
  }

  function buildTemplate() {
    return {
      name: KLC_NAME, shortName: 'TickRes',
      calcParams: [DEFAULT_PARAMS.th, DEFAULT_PARAMS.max_pct],
      precision: 0,
      // Two invisible series pin the y-axis to ±max_pct (KLineChart sizes the
      // axis from figure values; the columns themselves are custom-drawn).
      figures: [
        { key: 'top', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) },
        { key: 'bot', title: '', type: 'line', styles: () => ({ color: 'rgba(0,0,0,0)' }) },
      ],
      calc(dataList, ind) {
        const m = (ind && ind.calcParams && ind.calcParams[1]) || DEFAULT_PARAMS.max_pct;
        return dataList.map(() => ({ top: m, bot: -m }));
      },
      createTooltipDataSource({ kLineDataList, indicator, crosshair }) {
        const th = (indicator.calcParams && indicator.calcParams[0]) || DEFAULT_PARAMS.th;
        const name = 'Tick Resistance';
        const i = crosshair && crosshair.dataIndex;
        const bars = kLineDataList || [];
        const values = [];
        if (Number.isInteger(i) && bars[i] && !bars[i]._placeholder) {
          const s = statsFor(bars, i, i, th)[i];
          const ext = indicator.extendData || {};
          if (s) {
            const up = ext.up_color || DEFAULT_PARAMS.up_color, dn = ext.dn_color || DEFAULT_PARAMS.dn_color;
            const muted = '#9598a1';
            values.push(
              { title: { text: t('tickres.pos', '正阻力 '), color: muted }, value: { text: fmtPct(s.pos_res), color: up } },
              { title: { text: t('tickres.neg', '反阻力 '), color: muted }, value: { text: fmtPct(s.neg_res), color: dn } },
              { title: { text: t('tickres.upPush', '上推 '), color: muted }, value: { text: fmtLeg(s.push_up, s.up_leg), color: muted } },
              { title: { text: t('tickres.dnPush', '下推 '), color: muted }, value: { text: fmtLeg(s.push_dn, s.dn_leg), color: muted } },
              { title: { text: t('tickres.legs', '來回 '), color: muted }, value: { text: String(s.legs), color: muted } },
            );
          } else {
            values.push({ title: '', value: { text: t('tickres.noTicks', '無逐筆資料'), color: '#787b86' } });
          }
        }
        return { name, calcParamsText: `(${th})`, values, icons: [] };
      },
      draw({ ctx, kLineDataList, indicator, visibleRange, barSpace, xAxis, yAxis }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden === true) return true;
        const bars = kLineDataList || [];
        const th = (indicator.calcParams && indicator.calcParams[0]) || DEFAULT_PARAMS.th;
        const from = Math.max(0, visibleRange.realFrom != null ? visibleRange.realFrom : visibleRange.from);
        const to = Math.min(bars.length - 1, visibleRange.realTo != null ? visibleRange.realTo : visibleRange.to);
        const S = statsFor(bars, from, to, th);
        const maxPct = Math.max(100, Number(ext.max_pct) || DEFAULT_PARAMS.max_pct);
        const chopLegs = Number(ext.chop_legs) || DEFAULT_PARAMS.chop_legs;
        const upC = ext.up_color || DEFAULT_PARAMS.up_color, dnC = ext.dn_color || DEFAULT_PARAMS.dn_color;
        const chopC = ext.chop_color || DEFAULT_PARAMS.chop_color;
        const Y = v => yAxis.convertToPixel(v);
        const y0 = Y(0);
        const w = Math.max(1, Math.floor(((barSpace && barSpace.gapBar) || 4) * 0.8));
        ctx.save();
        // ±100% guides
        ctx.strokeStyle = 'rgba(149,152,161,0.35)'; ctx.setLineDash([3, 3]); ctx.lineWidth = 1;
        const xa = xAxis.convertToPixel(from), xb = xAxis.convertToPixel(to);
        for (const v of [100, -100]) { const y = Math.round(Y(v)) + 0.5; ctx.beginPath(); ctx.moveTo(Math.min(xa, xb) - 20, y); ctx.lineTo(Math.max(xa, xb) + 20, y); ctx.stroke(); }
        ctx.setLineDash([]);
        for (let i = from; i <= to; i++) {
          const s = S[i]; if (!s) continue;
          const kind = kindOf(s, chopLegs);
          const x = Math.round(xAxis.convertToPixel(i) - w / 2);
          const col = (v, base) => {
            if (kind === 'chop') return rgba(chopC, 0.85);
            return rgba(base, v >= 1 ? 1 : 0.55);              // ≥100%: pushed back fully
          };
          if (s.pos_res != null) {
            const v = Math.min(s.pos_res * 100, maxPct);
            ctx.fillStyle = col(s.pos_res, upC);
            const y = Y(v); ctx.fillRect(x, Math.min(y, y0), w, Math.max(1, Math.abs(y0 - y)));
          }
          if (s.neg_res != null) {
            const v = Math.min(s.neg_res * 100, maxPct);
            ctx.fillStyle = col(s.neg_res, dnC);
            const y = Y(-v); ctx.fillRect(x, Math.min(y, y0), w, Math.max(1, Math.abs(y - y0)));
          }
        }
        ctx.restore();
        return true;   // custom draw only
      },
    };
  }

  function _calc(p) { return [Number(p.th) || DEFAULT_PARAMS.th, Number(p.max_pct) || DEFAULT_PARAMS.max_pct]; }
  function add(chart, params) {
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    const paneId = chart.createIndicator({
      name: KLC_NAME, calcParams: _calc(p), extendData: extOf(p),
    }, false, { height: 90 });
    _instances.push({ chart, paneId, params: p, hidden: false });
    return paneId;
  }
  function remove(chart, paneId) {
    _instances = _instances.filter(x => !(x.chart === chart && x.paneId === paneId));
    try { chart.removeIndicator(paneId, KLC_NAME); } catch (e) { /* ignore */ }
  }
  function applyParams(chart, paneId, params, visible) {
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    const inst = _instances.find(x => x.chart === chart && x.paneId === paneId);
    if (inst) { inst.params = p; inst.hidden = visible === false; }
    const e = extOf(p); if (visible === false) e.hidden = true;
    try {
      chart.overrideIndicator({ name: KLC_NAME, calcParams: _calc(p), extendData: e }, paneId);
    } catch (x) { /* ignore */ }
  }

  // Forming-bar refresh in replay: re-request on every replay step (throttled
  // by the fetch queue); finished bars stay cached.
  let _lastAsof = null;
  setInterval(() => {
    if (!_instances.length) return;
    const a = replayAsof();
    if (a !== _lastAsof) { _lastAsof = a; redrawAll(); }
  }, 200);
  window.addEventListener('app:symbolChanged', () => { forming.clear(); redrawAll(); });
  window.addEventListener('app:sessionChanged', () => { forming.clear(); redrawAll(); });

  const api = { type: TYPE, name: 'Tick Resistance', defaultParams: { ...DEFAULT_PARAMS }, paramSchema: PARAM_SCHEMA,
    add, remove, applyParams };
  if (typeof klinecharts !== 'undefined') api.klineTemplate = buildTemplate();
  if (typeof window !== 'undefined') window.TickResistanceIndicator = api;
})();
