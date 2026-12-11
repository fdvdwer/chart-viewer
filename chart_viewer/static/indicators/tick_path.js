/* ============================================================================
 * tick_path.js — Tick Path: click any bar to see how it formed, print by print.
 *
 * While this indicator is on, a plain click on a bar (no drawing tool active,
 * not a drag) opens a floating panel:
 *   - price path of every print inside the bar (x = seconds into the bar),
 *     each print dotted 外盤 / 內盤, open line, high / low marked
 *   - 外 / 內 volume columns underneath
 *   - hover → time, price, volume, side of that print
 *   - header: OHLC + Tick Resistance stats (正阻力 / 反阻力 / 上推 / 下推 / 來回)
 * The clicked bar gets a light band on the chart.
 *
 * Replay: only prints already played are shown (end = the replay clock), and
 * the panel keeps updating while the selected bar is still forming.
 * Data: GET /api/tick_prints, POST /api/tick_bar_stats.
 * ========================================================================== */
(function () {
  const KLC_NAME = 'TickPath';
  const TYPE = 'tick_path';
  const DEFAULT_PARAMS = { band_color: '#2962ff', advance: 'auto' };
  const PARAM_SCHEMA = [
    { type: 'section', label: '顯示' },
    { key: 'band_color', label: '選取 K 棒標示顏色', type: 'color', default: '#2962ff' },
    { type: 'section', label: '換下一根（單根模式）' },
    { key: 'advance', label: 'K 棒播完後', type: 'enum', default: 'auto', options: [
      { value: 'auto',  label: '自動跳到下一根' },
      { value: 'click', label: '停住，滑鼠點下一根才換' },
    ] },
  ];
  const t = (k, fb) => (window.I18n && window.I18n.t && window.I18n.t(k) !== k ? window.I18n.t(k) : fb);
  const UP = '#26a69a', DN = '#ef5350', MUTED = '#9598a1', GRID = 'rgba(149,152,161,0.15)';

  let _instances = [];                 // { chart, paneId, params, hidden }
  let _sel = null;                     // { chart, ts, endTs, tfMs, sym, ses }
  let _follow = true;                  // true: always show the newest bar (replay cursor bar)
  const POS_KEY = 'chart_viewer_tickpath_panel_v1';
  const MODE_KEY = 'chart_viewer_tickpath_mode_v1';
  // 'bar' = 單根: one bar's path, starts fresh at every new bar.
  // 'run' = 連續: one unbroken path from the replay start (選擇K線) to now.
  let _mode = (() => { try { return localStorage.getItem(MODE_KEY) === 'run' ? 'run' : 'bar'; } catch (e) { return 'bar'; } })();
  let _runStart = null;                // 連續 start override (a clicked bar); null = replay pick point
  let _statsAt = 0, _lastPick = null;
  // Chart style: 'line' = every print (step line + dots), 'ohlc' = 美國線,
  // 'candle' = K 線. Bar styles group prints into time buckets sized to the
  // panel width, so a small panel stays readable.
  const STYLE_KEY = 'chart_viewer_tickpath_style_v1';
  const STYLES = ['line', 'ohlc', 'candle'];
  let _style = (() => { try { const v = localStorage.getItem(STYLE_KEY); return STYLES.includes(v) ? v : 'line'; } catch (e) { return 'line'; } })();
  let _hoverX = null;
  const BUCKETS = [100, 200, 250, 500, 1e3, 2e3, 5e3, 10e3, 15e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3];
  function runOn() { return _mode === 'run' && replayAsof() != null; }
  function runStartTs() {
    const R = window.Replay;
    return _runStart != null ? _runStart : (R && R.pickTs != null ? R.pickTs : null);
  }
  let _panel = null, _data = null, _stats = null, _hoverI = -1, _lastFetchEnd = null, _busy = false;

  // ---- helpers ------------------------------------------------------------
  function realLen(bars) { for (let i = 0; i < bars.length; i++) if (bars[i]._placeholder) return i; return bars.length; }
  function tfMsOf(bars, N) {
    let m = Infinity;
    for (let i = 1; i < Math.min(N, 400); i++) { const d = bars[i].timestamp - bars[i - 1].timestamp; if (d > 0 && d < m) m = d; }
    return Number.isFinite(m) ? m : 60000;
  }
  function replayAsof() {
    const R = window.Replay;
    if (!R || !R.active) return null;
    if (R.subTf === 'tick') { const last = R.subBars && R.subBars[R.cursorIdx - 1]; return last ? last.timestamp + 1 : R.cursorTimestamp; }
    return R.cursorTimestamp;
  }
  const fmtT = ms => new Date(ms).toLocaleTimeString('sv-SE', { timeZone: 'America/New_York', hour12: false });
  const fmtD = ms => new Date(ms).toLocaleString('sv-SE', { timeZone: 'America/New_York', hour12: false }).slice(0, 16);
  const pct = v => (v == null ? '—' : `${Math.round(v * 100)}%`);
  function fmtDur(ms, frac) {
    if (ms < 60000) return `${(ms / 1000).toFixed(frac ? 2 : 0)}s`;
    const sec = Math.floor(ms / 1000), h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, ss = sec % 60;
    return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m${String(ss).padStart(2, '0')}s`;
  }

  // ---- click wiring (per chart) -------------------------------------------
  function wire(chart) {
    const dom = chart.getDom && chart.getDom();
    if (!dom || dom._tickPathWired) return;
    dom._tickPathWired = true;
    let down = null;
    dom.addEventListener('mousedown', e => { down = { x: e.clientX, y: e.clientY }; }, true);
    dom.addEventListener('mouseup', e => {
      const d = down; down = null;
      if (!d || e.button !== 0 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
      if (!_instances.some(x => x.chart === chart && !x.hidden)) return;
      if (window.Drawing && window.Drawing.activeTool && window.Drawing.activeTool !== 'cross') return;
      const r = dom.getBoundingClientRect();
      let pt;
      try { pt = chart.convertFromPixel([{ x: e.clientX - r.left, y: e.clientY - r.top }], { paneId: 'candle_pane' }); } catch (x) { return; }
      pt = Array.isArray(pt) ? pt[0] : pt;
      const bars = chart.getDataList ? chart.getDataList() : [];
      const i = pt && pt.dataIndex;
      if (!Number.isInteger(i) || !bars[i] || bars[i]._placeholder) return;
      // Only a click ON the candle (between its high and low, a few px of
      // slack) picks it — a stray click on empty chart space must not pin.
      try {
        const px = chart.convertToPixel([{ dataIndex: i, value: bars[i].high }, { dataIndex: i, value: bars[i].low }], { paneId: 'candle_pane' });
        const yH = px[0].y, yL = px[1].y, y = e.clientY - r.top;
        if (y < Math.min(yH, yL) - 6 || y > Math.max(yH, yL) + 6) return;
      } catch (x) { return; }
      if (runOn()) {                   // 連續: the clicked bar becomes the new start
        if (chart !== (window.App && window.App.chart)) return;
        _runStart = bars[i].timestamp; _follow = true; _sel = null; followTick();
        return;
      }
      _follow = false;                 // a clicked bar is pinned until 跟隨最新
      select(chart, bars, i);
    });
  }

  function select(chart, bars, i) {
    const N = realLen(bars), tfMs = tfMsOf(bars, N);
    const ts = bars[i].timestamp;
    const nxt = i + 1 < N ? bars[i + 1].timestamp : Infinity;
    const sym = (window.App && window.App.currentSymbol) || '';
    const ses = (window.Sessions && window.Sessions.param) ? (window.Sessions.param(sym) || '') : '';
    _sel = { chart, ts, endTs: Math.min(ts + tfMs, nxt), tfMs, sym, ses };
    _data = null; _stats = null; _lastFetchEnd = null; _hoverI = -1;
    if (!panelOn()) return;
    openPanel();
    refresh(true);
    redrawAll();
  }

  // The panel lives with the MAIN chart's instance: eye on → shown, off → closed.
  function mainInst() { const c = window.App && window.App.chart; return _instances.find(x => x.chart === c); }
  function panelOn() { const m = mainInst(); return !!(m && !m.hidden); }

  /** Follow mode: keep the panel on the newest bar — the bar being played in
   *  replay, else the last bar of the main chart — and switch automatically
   *  when a new bar starts. */
  function followTick() {
    if (!panelOn()) return;
    const chart = window.App && window.App.chart;
    if (!chart || !chart.getDataList) return;
    // 換下一根 setting — only for a bar we watched form during replay:
    //  auto  → when it finishes, move on to the next bar (and keep following)
    //  click → when it finishes, stay on it until the user clicks a bar
    const advance = ((mainInst() || {}).params || {}).advance || 'auto';
    const asof = replayAsof();
    const done = _sel && !_sel.run && asof != null && asof >= _sel.endTs;
    if (done && advance === 'auto' && _sel.formingSeen) _follow = true;
    if (done && advance === 'click' && _follow && !runOn() && _sel.chart === chart) { _follow = false; render(); }
    if (!_follow) return;
    const bars = chart.getDataList();
    const N = realLen(bars);
    if (!N) return;
    if (runOn()) {
      const pk = window.Replay && window.Replay.pickTs;
      if (pk !== _lastPick) { _lastPick = pk; _runStart = null; }
      const st = runStartTs();
      if (st != null && (!_sel || !_sel.run || _sel.ts !== st || _sel.chart !== chart)) selectRun(chart, st);
      return;
    }
    const i = N - 1;
    if (!_sel || _sel.run || _sel.chart !== chart || _sel.ts !== bars[i].timestamp || _sel.tfMs !== tfMsOf(bars, N)) {
      select(chart, bars, i);
    }
  }

  function selectRun(chart, startTs) {
    const sym = (window.App && window.App.currentSymbol) || '';
    const ses = (window.Sessions && window.Sessions.param) ? (window.Sessions.param(sym) || '') : '';
    const bars = chart.getDataList ? chart.getDataList() : [];
    const tfMs = tfMsOf(bars, realLen(bars));
    _sel = { chart, ts: startTs, endTs: startTs + tfMs, tfMs, sym, ses, run: true };
    _data = null; _stats = null; _lastFetchEnd = null; _hoverI = -1; _statsAt = 0;
    if (!panelOn()) return;
    openPanel();
    refresh(true);
    redrawAll();
  }

  /** 連續 mode: append only the prints played since the last fetch; a rewind
   *  (asof moved back) trims the tail locally. */
  async function refreshRun(force) {
    const sel = _sel;
    const end = replayAsof();
    if (end == null) return;
    if (!force && end === _lastFetchEnd) return;
    if (end <= sel.ts) { _data = { t: [], p: [], v: [], s: [] }; _stats = null; _lastFetchEnd = end; sel.endTs = sel.ts + sel.tfMs; render(); return; }
    if (_data && _lastFetchEnd != null && end < _lastFetchEnd) {
      let k = _data.t.length; while (k > 0 && _data.t[k - 1] >= end) k--;
      for (const key of ['t', 'p', 'v', 's']) _data[key].length = k;
      _lastFetchEnd = end; _statsAt = 0;
    }
    const from = (_data && _lastFetchEnd != null) ? _lastFetchEnd : sel.ts;
    _busy = true;
    try {
      if (end > from) {
        const q = new URLSearchParams({ symbol: sel.sym, start: from, end, max_items: 200000 });
        if (sel.ses) q.set('session', sel.ses);
        const d = await fetch('/api/tick_prints?' + q).then(r => r.json());
        if (sel !== _sel) return;
        if (!_data) _data = { t: [], p: [], v: [], s: [] };
        for (const key of ['t', 'p', 'v', 's']) for (const x of d[key]) _data[key].push(x);
        // chunk cut short → resume after its last print on the next poll
        if (d.truncated && d.t.length) { _lastFetchEnd = d.t[d.t.length - 1] + 1; render(); return; }
      }
      _lastFetchEnd = end;
      // stretch the x-axis in whole bars so the path doesn't rescale every print
      if (end > sel.endTs) sel.endTs = sel.ts + Math.ceil((end - sel.ts) / sel.tfMs) * sel.tfMs;
      const now = Date.now();
      if (force || now - _statsAt > 1000) {
        _statsAt = now;
        const st = await fetch('/api/tick_bar_stats', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: sel.sym, session: sel.ses || null, bars: [sel.ts], tf_ms: end - sel.ts + 1,
            th: 10, asof: end }) }).then(r => r.json());
        if (sel !== _sel) return;
        _stats = (st && st[0]) || null;
      }
      render();
    } catch (e) { /* keep last */ } finally { _busy = false; }
  }

  async function refresh(force) {
    if (!_sel || _busy) return;
    if (_sel.run) return refreshRun(force);
    const asof = replayAsof();
    const end = asof != null ? Math.min(_sel.endTs, asof) : _sel.endTs;
    if (!force && end === _lastFetchEnd) return;
    if (asof != null && asof <= _sel.ts) { _data = { t: [], p: [], v: [], s: [] }; _stats = null; _lastFetchEnd = end; render(); return; }
    _busy = true;
    const sel = _sel;
    try {
      const q = new URLSearchParams({ symbol: sel.sym, start: sel.ts, end });
      if (sel.ses) q.set('session', sel.ses);
      const [d, st] = await Promise.all([
        fetch('/api/tick_prints?' + q).then(r => r.json()),
        fetch('/api/tick_bar_stats', { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ symbol: sel.sym, session: sel.ses || null, bars: [sel.ts], tf_ms: sel.endTs - sel.ts,
            th: 10, ...(asof != null ? { asof: end } : {}) }) }).then(r => r.json()),
      ]);
      if (sel !== _sel) return;
      _data = d; _stats = (st && st[0]) || null; _lastFetchEnd = end;
      if (asof != null && end < sel.endTs) sel.formingSeen = true;
      render();
    } catch (e) { /* keep last */ } finally { _busy = false; }
  }
  setInterval(() => {
    followTick();
    if (_sel && _panel && _panel.style.display !== 'none' && replayAsof() != null) refresh(false);
  }, 200);

  // ---- panel ----------------------------------------------------------------
  function openPanel() {
    if (_panel) { _panel.style.display = ''; return; }
    const el = document.createElement('div');
    el.className = 'tick-path-panel';
    el.style.cssText = 'position:fixed;right:70px;top:110px;width:560px;height:420px;min-width:320px;min-height:240px;'
      + 'z-index:9000;background:#1e222d;display:flex;flex-direction:column;resize:both;overflow:hidden;'
      + 'border:1px solid #2a2e39;border-radius:6px;box-shadow:0 6px 24px rgba(0,0,0,.45);color:#d1d4dc;'
      + 'font:12px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none;';
    try {
      const pos = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (pos) {
        el.style.left = `${Math.max(0, Math.min(pos.left, window.innerWidth - 120))}px`;
        el.style.top = `${Math.max(0, Math.min(pos.top, window.innerHeight - 60))}px`;
        el.style.right = 'auto';
        if (pos.width) el.style.width = `${pos.width}px`;
        if (pos.height) el.style.height = `${pos.height}px`;
      }
    } catch (e) { /* ignore */ }
    el.innerHTML = `
      <div class="tp-head" style="display:flex;align-items:center;gap:8px;padding:6px 10px;border-bottom:1px solid #2a2e39;cursor:move">
        <b class="tp-title" style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0"></b><span class="tp-sub" style="color:${MUTED};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;flex-shrink:2"></span>
        <span style="flex:1"></span>
        <button class="tp-style" style="background:none;border:1px solid #2a2e39;border-radius:4px;color:#d1d4dc;font-size:11px;padding:2px 8px;cursor:pointer;white-space:nowrap;flex-shrink:0"></button>
        <button class="tp-mode" style="background:none;border:1px solid #2a2e39;border-radius:4px;color:#d1d4dc;font-size:11px;padding:2px 8px;cursor:pointer;white-space:nowrap;flex-shrink:0"></button>
        <button class="tp-follow" style="background:none;border:1px solid #2a2e39;border-radius:4px;color:${MUTED};font-size:11px;padding:2px 8px;cursor:pointer;white-space:nowrap;flex-shrink:0"></button>
        <button class="tp-close" style="background:none;border:0;color:${MUTED};font-size:16px;cursor:pointer;line-height:1">×</button>
      </div>
      <div class="tp-stats" style="padding:5px 10px;color:${MUTED};display:flex;flex-wrap:wrap;gap:4px 14px"></div>
      <canvas class="tp-canvas" style="display:block;width:100%;flex:1;min-height:120px"></canvas>
      <div class="tp-hover" style="padding:4px 10px 7px;color:${MUTED};min-height:16px"></div>`;
    document.body.appendChild(el);
    _panel = el;
    // × = turn the indicator's eye off (keeps the legend in sync)
    el.querySelector('.tp-close').addEventListener('click', () => {
      const IM = window.IndicatorManager;
      const inst = IM && IM.getActive && IM.getActive().find(a => a.type === TYPE);
      if (inst && IM.setVisibility) IM.setVisibility(inst.id, false); else closePanel();
    });
    el.querySelector('.tp-follow').addEventListener('click', () => { _follow = true; _runStart = null; _sel = null; followTick(); render(); });
    el.querySelector('.tp-style').addEventListener('click', () => {
      _style = STYLES[(STYLES.indexOf(_style) + 1) % STYLES.length];
      try { localStorage.setItem(STYLE_KEY, _style); } catch (e) { /* ignore */ }
      render();
    });
    el.querySelector('.tp-mode').addEventListener('click', () => {
      _mode = _mode === 'run' ? 'bar' : 'run';
      try { localStorage.setItem(MODE_KEY, _mode); } catch (e) { /* ignore */ }
      _follow = true; _runStart = null; _sel = null; followTick(); render(); redrawAll();
    });
    const savePos = () => {
      const r = el.getBoundingClientRect();
      try { localStorage.setItem(POS_KEY, JSON.stringify({ left: r.left, top: r.top, width: r.width, height: r.height })); } catch (e) { /* ignore */ }
    };
    if (window.ResizeObserver) {
      let rt = null;
      new ResizeObserver(() => { render(); clearTimeout(rt); rt = setTimeout(savePos, 300); }).observe(el);
    }
    // drag by header
    const head = el.querySelector('.tp-head');
    head.addEventListener('mousedown', e => {
      if (e.target.closest('.tp-close')) return;
      const r = el.getBoundingClientRect(), ox = e.clientX - r.left, oy = e.clientY - r.top;
      const mv = ev => { el.style.left = `${ev.clientX - ox}px`; el.style.top = `${ev.clientY - oy}px`; el.style.right = 'auto'; };
      const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); savePos(); };
      window.addEventListener('mousemove', mv); window.addEventListener('mouseup', up);
    });
    const cv = el.querySelector('.tp-canvas');
    cv.addEventListener('mousemove', e => { const r = cv.getBoundingClientRect(); hoverAt(e.clientX - r.left); });
    cv.addEventListener('mouseleave', () => { _hoverI = -1; _hoverX = null; render(); });
    el.addEventListener('keydown', e => e.stopPropagation());
  }
  function closePanel() {
    if (_panel) _panel.style.display = 'none';
    _sel = null; _data = null; _stats = null;
    redrawAll();
  }
  function showPanel() {
    openPanel();
    if (_sel) { refresh(true); render(); } else if (_follow) followTick();
    else { _follow = true; followTick(); }
    if (!_sel) render();
  }

  // layout shared by render + hover
  function layout(cv) {
    const W = cv.clientWidth, H = cv.clientHeight;
    return { W, H, L: 8, R: W - 62, T: 10, PB: H - 78, VT: H - 66, VB: H - 18 };
  }
  function xOf(ms, g) { const span = Math.max(1, _sel.endTs - _sel.ts); return g.L + (ms - _sel.ts) / span * (g.R - g.L); }

  function hoverAt(x) {
    if (!_data || !_data.t.length) return;
    _hoverX = x;
    const g = layout(_panel.querySelector('.tp-canvas'));
    let best = -1, bd = Infinity;
    for (let i = 0; i < _data.t.length; i++) { const d = Math.abs(xOf(_data.t[i], g) - x); if (d < bd) { bd = d; best = i; } }
    _hoverI = best; render();
  }

  /** Group prints into buckets of the smallest nice size that gives each
   *  bar at least minPx of width. */
  function buildBuckets(d, g, minPx) {
    const span = Math.max(1, _sel.endTs - _sel.ts), W = Math.max(1, g.R - g.L);
    const bms = BUCKETS.find(b => b / span * W >= minPx) || BUCKETS[BUCKETS.length - 1];
    const out = [];
    let cur = null;
    for (let i = 0; i < d.t.length; i++) {
      const k = Math.floor((d.t[i] - _sel.ts) / bms);
      if (!cur || cur.k !== k) { cur = { k, t0: _sel.ts + k * bms, o: d.p[i], h: d.p[i], l: d.p[i], c: d.p[i], n: 0, buy: 0, sell: 0, other: 0 }; out.push(cur); }
      const p = d.p[i];
      if (p > cur.h) cur.h = p; if (p < cur.l) cur.l = p; cur.c = p; cur.n++;
      if (d.s[i] === 1) cur.buy += d.v[i]; else if (d.s[i] === 2) cur.sell += d.v[i]; else cur.other += d.v[i];
    }
    return { bms, list: out };
  }

  function render() {
    if (!_panel) return;
    const fb = _panel.querySelector('.tp-follow');
    const sb = _panel.querySelector('.tp-style');
    if (sb) sb.textContent = _style === 'ohlc' ? t('tickpath.styleOhlc', '美國線') : _style === 'candle' ? t('tickpath.styleCandle', 'K 線') : t('tickpath.styleLine', '逐筆線');
    const mb = _panel.querySelector('.tp-mode');
    if (mb) {
      mb.textContent = _mode === 'run' ? t('tickpath.modeRun', '連續') : t('tickpath.modeBar', '單根');
      mb.title = _mode === 'run'
        ? t('tickpath.modeRunTip', '連續：從選擇的 K 線一路畫到現在（點 K 棒可改起點）。按一下切回單根')
        : t('tickpath.modeBarTip', '單根：只畫一根 K 棒，換下一根就重新開始。按一下切成連續');
      mb.style.opacity = (_mode === 'run' && replayAsof() == null) ? '0.5' : '1';
    }
    if (fb) {
      fb.textContent = _follow ? t('tickpath.following', '跟隨最新 ●') : t('tickpath.follow', '跟隨最新');
      fb.style.color = _follow ? '#2962ff' : MUTED;
      fb.style.borderColor = _follow ? '#2962ff' : '#2a2e39';
    }
    if (!_sel) {
      _panel.querySelector('.tp-title').textContent = 'Tick Path';
      _panel.querySelector('.tp-sub').textContent = '';
      _panel.querySelector('.tp-stats').textContent = '';
      _panel.querySelector('.tp-hover').textContent = t('tickpath.hint', '滑鼠移到圖上看每一筆；點 K 棒可固定那一根，按「跟隨最新」回到最新');
      return;
    }
    const d = _data || { t: [], p: [], v: [], s: [] };
    const n = d.t.length;
    const tfMin = Math.round((_sel.endTs - _sel.ts) / 60000);
    let sub;
    if (_sel.run) {
      const endT = _lastFetchEnd != null ? _lastFetchEnd : _sel.ts;
      _panel.querySelector('.tp-title').textContent = `${_sel.sym} ${fmtD(_sel.ts)} → ${fmtT(Math.max(_sel.ts, endT - 1)).slice(0, 5)}`;
      sub = `${fmtDur(endT - _sel.ts)} · ${n} ${t('tickpath.prints', '筆')}`;
    } else {
      _panel.querySelector('.tp-title').textContent = `${_sel.sym} ${fmtD(_sel.ts)}`;
      sub = `${tfMin >= 1 ? tfMin + 'm' : Math.round((_sel.endTs - _sel.ts) / 1000) + 's'} · ${n} ${t('tickpath.prints', '筆')}`;
      if (replayAsof() != null && _lastFetchEnd != null && _lastFetchEnd < _sel.endTs) sub += ` · ${t('tickpath.forming', '形成中')}`;
      if (!_follow) sub += ` · ${t('tickpath.pinned', '已固定')}`;
    }
    if (d.truncated) sub += ' · …';
    _panel.querySelector('.tp-sub').textContent = sub;
    const st = _stats;
    const stEl = _panel.querySelector('.tp-stats');
    if (st) {
      const leg = (push, l) => (push > 0 && l ? `${Math.round(push)}${t('tickres.pts', '點')} ${l.secs.toFixed(1)}s ${t('tickres.buy', '外')}${l.buy}/${t('tickres.sell', '內')}${l.sell}` : '—');
      stEl.innerHTML = `<span>O <b style="color:#d1d4dc">${st.o}</b> H <b style="color:#d1d4dc">${st.h}</b> L <b style="color:#d1d4dc">${st.l}</b> C <b style="color:#d1d4dc">${st.c}</b></span>`
        + `<span>${t('tickres.pos', '正阻力 ')}<b style="color:${DN}">${pct(st.pos_res)}</b></span>`
        + `<span>${t('tickres.neg', '反阻力 ')}<b style="color:${UP}">${pct(st.neg_res)}</b></span>`
        + `<span>${t('tickres.upPush', '上推 ')}${leg(st.push_up, st.up_leg)}</span>`
        + `<span>${t('tickres.dnPush', '下推 ')}${leg(st.push_dn, st.dn_leg)}</span>`
        + `<span>${t('tickres.legs', '來回 ')}${st.legs}</span>`
        + `<span>${t('tickres.buy', '外')} <b style="color:${UP}">${st.buy}</b> / ${t('tickres.sell', '內')} <b style="color:${DN}">${st.sell}</b></span>`;
    } else {
      stEl.textContent = n ? '' : t('tickres.noTicks', '無逐筆資料');
    }

    const cv = _panel.querySelector('.tp-canvas');
    const dpr = window.devicePixelRatio || 1;
    const g = layout(cv);
    if (cv.width !== Math.round(g.W * dpr) || cv.height !== Math.round(g.H * dpr)) { cv.width = Math.round(g.W * dpr); cv.height = Math.round(g.H * dpr); }
    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, g.W, g.H);
    ctx.font = '11px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif';
    // time grid (every 10 s for ≤ 2 min bars, else ~6 ticks)
    const span = _sel.endTs - _sel.ts;
    const STEPS = [10e3, 30e3, 60e3, 120e3, 300e3, 600e3, 900e3, 1800e3, 3600e3, 7200e3, 14400e3];
    const step = span <= 120000 ? 10000 : (STEPS.find(x => span / x <= 7) || 14400e3);
    ctx.strokeStyle = GRID; ctx.fillStyle = MUTED; ctx.lineWidth = 1;
    // 連續: faint mark at every bar start (skipped when too dense to read)
    if (_sel.run && span / _sel.tfMs <= 120) {
      ctx.strokeStyle = 'rgba(149,152,161,0.07)';
      for (let k = _sel.tfMs; k < span; k += _sel.tfMs) {
        const x = Math.round(xOf(_sel.ts + k, g)) + 0.5;
        ctx.beginPath(); ctx.moveTo(x, g.T); ctx.lineTo(x, g.PB); ctx.stroke();
      }
      ctx.strokeStyle = GRID;
    }
    const g0 = span <= 120000 ? 0 : Math.ceil(_sel.ts / step) * step - _sel.ts;
    for (let k = g0; k <= span; k += step) {
      const x = Math.round(xOf(_sel.ts + k, g)) + 0.5;
      ctx.beginPath(); ctx.moveTo(x, g.T); ctx.lineTo(x, g.VB); ctx.stroke();
      const lbl = span <= 120000 ? `${k / 1000}s` : fmtT(_sel.ts + k).slice(0, 5);
      ctx.fillText(lbl, Math.min(x + 2, g.R - 24), g.H - 5);
    }
    if (!n) { ctx.fillStyle = MUTED; ctx.fillText(t('tickres.noTicks', '無逐筆資料'), g.L + 10, g.T + 20); return; }

    let hi = -Infinity, lo = Infinity, vmax = 1;
    for (let i = 0; i < n; i++) { if (d.p[i] > hi) hi = d.p[i]; if (d.p[i] < lo) lo = d.p[i]; if (d.v[i] > vmax) vmax = d.v[i]; }
    const pad = Math.max(2, (hi - lo) * 0.08); const pH = hi + pad, pL = lo - pad;
    const yP = p => g.T + (pH - p) / (pH - pL) * (g.PB - g.T);
    // price grid + right axis labels
    const pStep = niceStep((pH - pL) / 5);
    ctx.textAlign = 'left';
    for (let p = Math.ceil(pL / pStep) * pStep; p <= pH; p += pStep) {
      const y = Math.round(yP(p)) + 0.5;
      ctx.strokeStyle = GRID; ctx.beginPath(); ctx.moveTo(g.L, y); ctx.lineTo(g.R, y); ctx.stroke();
      ctx.fillStyle = MUTED; ctx.fillText(String(Math.round(p)), g.R + 6, y + 4);
    }
    // open line
    const yo = Math.round(yP(d.p[0])) + 0.5;
    ctx.strokeStyle = 'rgba(209,212,220,0.45)'; ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(g.L, yo); ctx.lineTo(g.R, yo); ctx.stroke(); ctx.setLineDash([]);
    const hv = _panel.querySelector('.tp-hover');
    if (_style !== 'line') { renderBars(ctx, d, g, yP, hi, lo, hv); return; }
    // step path
    ctx.strokeStyle = '#d1d4dc'; ctx.lineWidth = 1.2; ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = xOf(d.t[i], g), y = yP(d.p[i]);
      if (!i) ctx.moveTo(x, y); else { ctx.lineTo(x, yP(d.p[i - 1])); ctx.lineTo(x, y); }
    }
    ctx.stroke();
    // prints: dot per print, sized by volume, coloured 外/內
    const dense = n / Math.max(1, g.R - g.L) > 1.5;
    for (let i = 0; i < n; i++) {
      const x = xOf(d.t[i], g), y = yP(d.p[i]);
      const r = dense ? 1.2 : 1.5 + Math.min(4, Math.sqrt(d.v[i]) * 0.7);
      ctx.fillStyle = d.s[i] === 1 ? UP : d.s[i] === 2 ? DN : MUTED;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    }
    // high / low tags
    const iH = d.p.indexOf(hi), iL = d.p.indexOf(lo);
    ctx.fillStyle = '#d1d4dc';
    ctx.fillText(`H ${hi}`, Math.min(xOf(d.t[iH], g) + 6, g.R - 60), yP(hi) - 4);
    ctx.fillText(`L ${lo}`, Math.min(xOf(d.t[iL], g) + 6, g.R - 60), yP(lo) + 13);
    // volume columns (外 up from the mid line, 內 down)
    const vm = (g.VT + g.VB) / 2;
    ctx.strokeStyle = GRID; ctx.beginPath(); ctx.moveTo(g.L, vm + 0.5); ctx.lineTo(g.R, vm + 0.5); ctx.stroke();
    const vh = (g.VB - g.VT) / 2;
    for (let i = 0; i < n; i++) {
      const x = Math.round(xOf(d.t[i], g)), h = Math.max(1, d.v[i] / vmax * vh);
      ctx.fillStyle = d.s[i] === 1 ? UP : d.s[i] === 2 ? DN : MUTED;
      if (d.s[i] === 2) ctx.fillRect(x - 1, vm, 2, h); else ctx.fillRect(x - 1, vm - h, 2, h);
    }
    ctx.fillStyle = MUTED; ctx.fillText(`${t('tickres.buy', '外')}/${t('tickres.sell', '內')}`, g.R + 6, vm + 4);
    // hover
    if (_hoverI >= 0 && _hoverI < n) {
      const i = _hoverI, x = Math.round(xOf(d.t[i], g)) + 0.5;
      ctx.strokeStyle = 'rgba(209,212,220,0.5)'; ctx.setLineDash([2, 2]);
      ctx.beginPath(); ctx.moveTo(x, g.T); ctx.lineTo(x, g.VB); ctx.stroke(); ctx.setLineDash([]);
      const side = d.s[i] === 1 ? t('tickres.buy', '外') : d.s[i] === 2 ? t('tickres.sell', '內') : '?';
      // Chart time = exchange clock + 60 s (bars are labelled by their END
      // minute), so the print's real exchange time is 60 s earlier.
      const ex = d.t[i] - 60000, ms = String(ex % 1000).padStart(3, '0');
      hv.textContent = `#${i + 1}  ${fmtT(ex)}.${ms}  ${d.p[i]}  ×${d.v[i]}  ${side}  (+${fmtDur(d.t[i] - _sel.ts, true)})`;
    } else {
      hv.textContent = _sel.run
        ? t('tickpath.hintRun', '滑鼠移到圖上看每一筆；點 K 棒可把起點改到那一根，按「跟隨最新」回到重播起點')
        : t('tickpath.hint', '滑鼠移到圖上看每一筆；點 K 棒可固定那一根，按「跟隨最新」回到最新');
    }
  }
  function idleHint() {
    return _sel.run
      ? t('tickpath.hintRun', '滑鼠移到圖上看每一筆；點 K 棒可把起點改到那一根，按「跟隨最新」回到重播起點')
      : t('tickpath.hint', '滑鼠移到圖上看每一筆；點 K 棒可固定那一根，按「跟隨最新」回到最新');
  }

  /** 美國線 / K 線: time-bucketed bars + bucketed 外/內 volume. */
  function renderBars(ctx, d, g, yP, hi, lo, hv) {
    const candle = _style === 'candle';
    const { bms, list } = buildBuckets(d, g, candle ? 6 : 4);
    const span = Math.max(1, _sel.endTs - _sel.ts);
    const bw = bms / span * (g.R - g.L);                       // px per bucket
    const body = Math.max(1, Math.floor(bw * (candle ? 0.7 : 0.6)));
    for (const b of list) {
      const cx = Math.round(xOf(b.t0, g) + bw / 2) + 0.5;
      const col = b.c > b.o ? UP : b.c < b.o ? DN : MUTED;
      ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(cx, Math.round(yP(b.h))); ctx.lineTo(cx, Math.round(yP(b.l)) + 1); ctx.stroke();
      if (candle) {
        const y1 = Math.round(yP(Math.max(b.o, b.c))), y2 = Math.round(yP(Math.min(b.o, b.c)));
        ctx.fillRect(Math.round(cx - body / 2), y1, body, Math.max(1, y2 - y1));
      } else {
        const arm = Math.max(1, Math.round(body / 2));
        ctx.lineWidth = Math.max(1, Math.min(2, bw / 4));
        ctx.beginPath();
        ctx.moveTo(cx - arm, Math.round(yP(b.o)) + 0.5); ctx.lineTo(cx, Math.round(yP(b.o)) + 0.5);
        ctx.moveTo(cx, Math.round(yP(b.c)) + 0.5); ctx.lineTo(cx + arm, Math.round(yP(b.c)) + 0.5);
        ctx.stroke();
      }
    }
    // high / low tags
    const bH = list.find(b => b.h === hi), bL = list.find(b => b.l === lo);
    ctx.fillStyle = '#d1d4dc';
    if (bH) ctx.fillText(`H ${hi}`, Math.min(xOf(bH.t0, g) + bw + 4, g.R - 60), yP(hi) - 4);
    if (bL) ctx.fillText(`L ${lo}`, Math.min(xOf(bL.t0, g) + bw + 4, g.R - 60), yP(lo) + 13);
    // volume: 外 up, 內 down, per bucket
    const vm = (g.VT + g.VB) / 2, vh = (g.VB - g.VT) / 2;
    ctx.strokeStyle = GRID; ctx.beginPath(); ctx.moveTo(g.L, vm + 0.5); ctx.lineTo(g.R, vm + 0.5); ctx.stroke();
    let vmax = 1;
    for (const b of list) vmax = Math.max(vmax, b.buy, b.sell);
    for (const b of list) {
      const x = Math.round(xOf(b.t0, g) + bw / 2 - body / 2);
      if (b.buy) { const h = Math.max(1, b.buy / vmax * vh); ctx.fillStyle = UP; ctx.fillRect(x, vm - h, body, h); }
      if (b.sell) { const h = Math.max(1, b.sell / vmax * vh); ctx.fillStyle = DN; ctx.fillRect(x, vm, body, h); }
    }
    ctx.fillStyle = MUTED; ctx.fillText(`${t('tickres.buy', '外')}/${t('tickres.sell', '內')}`, g.R + 6, vm + 4);
    // hover → the bucket under the mouse
    const k = _hoverX == null ? -1 : Math.floor((_hoverX - g.L) / bw);
    const hb = list.find(b => b.k === k);
    if (hb) {
      const x = Math.round(xOf(hb.t0, g) + bw / 2) + 0.5;
      ctx.strokeStyle = 'rgba(209,212,220,0.5)'; ctx.setLineDash([2, 2]);
      ctx.beginPath(); ctx.moveTo(x, g.T); ctx.lineTo(x, g.VB); ctx.stroke(); ctx.setLineDash([]);
      const a = hb.t0 - 60000, z = Math.min(hb.t0 + bms, _sel.endTs) - 60000;   // exchange clock
      const ft = ms => `${fmtT(ms)}${bms < 1000 ? '.' + String(ms % 1000).padStart(3, '0') : ''}`;
      hv.textContent = `${ft(a)}–${ft(z)}  O ${hb.o} H ${hb.h} L ${hb.l} C ${hb.c}  ${hb.n}${t('tickpath.prints', '筆')}  `
        + `${t('tickres.buy', '外')}${hb.buy} / ${t('tickres.sell', '內')}${hb.sell}`;
    } else {
      hv.textContent = `${t('tickpath.perBar', '每根')} ${bms < 1000 ? bms + 'ms' : fmtDur(bms)} · ${idleHint()}`;
    }
  }

  function niceStep(x) {
    const e = Math.pow(10, Math.floor(Math.log10(Math.max(x, 1e-9)))), m = x / e;
    return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 5 ? 5 : 10) * e;
  }

  // ---- KLineChart template: band on the selected bar ------------------------
  function buildTemplate() {
    return {
      name: KLC_NAME, shortName: 'TickPath', calcParams: [], figures: [],
      styles: { tooltip: { showRule: 'none' } },   // legend row comes from IndicatorManager
      calc(dataList) { return dataList.map(() => ({})); },
      createTooltipDataSource() { return { name: '', calcParamsText: '', values: [], icons: [] }; },
      draw({ ctx, kLineDataList, indicator, barSpace, xAxis, yAxis, bounding }) {
        const ext = (indicator && indicator.extendData) || {};
        if (ext.hidden || !_sel) return true;
        const bars = kLineDataList || [];
        let i = -1;
        for (let k = bars.length - 1; k >= 0; k--) if (bars[k].timestamp === _sel.ts) { i = k; break; }
        if (i < 0) return true;
        const w = Math.max(4, (barSpace && barSpace.bar) || 6);
        const x = xAxis.convertToPixel(i);
        ctx.save();
        const c = ext.band_color || DEFAULT_PARAMS.band_color;
        const m = /^#([0-9a-fA-F]{6})$/.exec(c); const v = m ? parseInt(m[1], 16) : 0x2962ff;
        ctx.fillStyle = `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},0.14)`;
        const h = (bounding && bounding.height) || ctx.canvas.height;
        ctx.fillRect(x - w / 2 - 1, 0, w + 2, h);
        ctx.restore();
        return true;
      },
    };
  }
  function redrawAll() {
    _instances = _instances.filter(x => x.chart);
    for (const inst of _instances) {
      try { inst.chart.overrideIndicator({ name: KLC_NAME, extendData: { ...inst.params, hidden: inst.hidden, _tick: Date.now() } }, inst.paneId); } catch (e) { /* ignore */ }
    }
  }

  function add(chart, params) {
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    const paneId = chart.createIndicator({ name: KLC_NAME, extendData: { ...p } }, true, { id: 'candle_pane' });
    _instances.push({ chart, paneId: paneId || 'candle_pane', params: p, hidden: false });
    wire(chart);
    if (chart === (window.App && window.App.chart)) { _follow = true; showPanel(); }
    return paneId || 'candle_pane';
  }
  function remove(chart, paneId) {
    _instances = _instances.filter(x => !(x.chart === chart && x.paneId === paneId));
    try { chart.removeIndicator(paneId || 'candle_pane', KLC_NAME); } catch (e) { /* ignore */ }
    if (chart === (window.App && window.App.chart) || (_sel && _sel.chart === chart)) closePanel();
  }
  function applyParams(chart, paneId, params, visible) {
    const p = { ...DEFAULT_PARAMS, ...(params || {}) };
    const inst = _instances.find(x => x.chart === chart && x.paneId === paneId);
    if (inst) { inst.params = p; inst.hidden = visible === false; }
    try { chart.overrideIndicator({ name: KLC_NAME, extendData: { ...p, hidden: visible === false } }, paneId || 'candle_pane'); } catch (e) { /* ignore */ }
    if (chart === (window.App && window.App.chart)) { if (visible === false) closePanel(); else showPanel(); }
  }
  // Symbol / session / TF change: drop the selection; follow mode re-picks.
  const reset = () => { _sel = null; _data = null; _stats = null; _follow = true; if (_panel && panelOn()) render(); };
  window.addEventListener('app:symbolChanged', reset);
  window.addEventListener('app:sessionChanged', reset);

  const api = { type: TYPE, name: 'Tick Path', defaultParams: { ...DEFAULT_PARAMS }, paramSchema: PARAM_SCHEMA,
    add, remove, applyParams, _select: select };
  if (typeof klinecharts !== 'undefined') api.klineTemplate = buildTemplate();
  if (typeof window !== 'undefined') window.TickPathIndicator = api;
})();
