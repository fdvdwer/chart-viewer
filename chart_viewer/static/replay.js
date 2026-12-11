/**
 * replay.js — TradingView-style replay engine.
 *
 * Behavior:
 *   - Display TF = window.App.currentTF (e.g. "15m")
 *   - Sub TF (driver) = user-chosen, default 1m
 *   - The latest display bar grows tick-by-tick as sub-bars stream in.
 *     When a sub-bar crosses the display-bar boundary, the in-progress
 *     bar is finalized and a new one is started.
 *
 * UI controls:
 *   選擇K線 - click chart to set replay start (truncates history at click point)
 *   ▶/⏸ - play/pause (Space)
 *   ▶| - step one sub-bar
 *   speed - tick rate multiplier (3x = ~333ms/sub-bar)
 *   subtf - granularity of replay driver (1m default)
 *   ▶▶| - jump to end (apply remaining sub-bars instantly)
 */
/* global */

const Replay = {
  chart: null,
  active: false,
  playing: false,
  picking: false,

  baseBars: [],          // all display bars from API (full range)
  displayBars: [],       // past bars + in-progress bar + LOOKAHEAD future placeholders
  subBars: [],           // sub-TF bars from cursor onwards (driver)
  cursorIdx: 0,          // pointer into subBars
  cursorTimestamp: null, // ms — TF-invariant cursor position
  // Highest cursorTimestamp ever reached during this replay session — only
  // grows. Used by branching-replay-spec §3.2.3: if cursorTimestamp <
  // maxCursorTs the user has navigated to a past bar (saw the future),
  // and the next order-on-main triggers the cursor-jump fork prompt.
  // Reset on Replay.start / _doExitReplay / enterReplayRestore alongside
  // cursorTimestamp.
  maxCursorTs: null,
  cursorBarIdx: 0,       // index in displayBars of the current in-progress bar
  inProgressBar: null,   // reference to displayBars[cursorBarIdx]
  tickHistory: [],       // stack of undo snapshots for step-back

  subTf: '1m',
  displayTfMs: 15 * 60000,
  subTfMs: 60000,

  intervalHandle: null,
  speed: 3,
  realTime: false,   // 實際時間 speed option (see rep-speed handler)
  pickTs: null,      // where the user started this replay (選擇K線 / 日期 / restore)

  // User's own PACING intent, in ms — set only when they manually pick a
  // sub-tick from the dropdown (see the change handler). Auto-align
  // (_autoPickSubTf) may force Replay.subTf FINER than this for a pane's
  // sake; when it does, play() batches multiple ticks per interval so
  // real-time playback speed still matches what the user actually chose
  // instead of silently slowing down 1:1 with the finer precision — see
  // _ticksPerStep(). null until the user picks one this session.
  _paceTfMs: null,
};
const TICK_HISTORY_CAP = 1000;

// ---- Tick replay (docs/specs/tick-replay-spec.md) ----------------------
// Replay.subTf === 'tick' drives the replay from /api/replay_stream: every
// trade print on trading days that have a tick file, the 1-min bar on days
// that don't. Played on a simulated market clock, matched per print, redrawn
// once per frame.
const SUB_TICK_MS = 1;                 // "finer than any TF" sentinel for parseTfMs('tick')
const TICK_STREAM_CHUNK = 150000;      // items per /api/replay_stream request
const TICK_HISTORY_CAP_TICK = 60000;   // step-back snapshots kept in tick mode
const MAX_TICKS_PER_FRAME = 5000;      // per play frame; the sim clock lags beyond this
const TICK_FRAME_MS = 50;              // play-loop frame interval in tick mode
const TICK_GAP_SKIP_MS = 5 * 60000;    // market gaps longer than this are skipped, not waited out
function _isTickMode() { return Replay.subTf === 'tick'; }
/** Step unit for `.` / `,` in tick mode: one minute, or the display bar
 *  when that's finer (seconds charts). */
function _tickStepMs() { return Math.min(60000, Replay.displayTfMs || 60000); }
Replay.FOG_PX = 500;    // legacy — kept for safety, no longer used for replay fog
const LOOKAHEAD_BARS = 100;   // always reserve 100 future time slots past cursor
window.Replay = Replay;

// The fixed price all placeholder bars sit at during replay. Set at cursor-
// pick time to the last real bar's close, and reused by tick() when pushing
// new placeholders. Constant across the whole replay session so placeholders
// form ONE flat invisible line instead of drifting doji dots.
Replay.placeholderFillPrice = 0;

// Tick-time chart redraw that bypasses KLineChart's `applyNewData(Init)`
// which calls `_chartStore.clear()` — wiping `_tooltipStore` (= the
// crosshair the user's mouse is hovering) and `_timeScaleStore` (= the
// visible-range offset, which causes view to snap right). The combination
// produces visible flicker every tick (~333ms): crosshair disappears
// briefly, view jumps to the right edge then JS restores it, fighting
// any in-progress user drag.
//
// Since we mutate `Replay.displayBars` in place (or push to it) BEFORE
// triggering redraw, and KLineChart's internal `_chartStore._dataList`
// is the same array reference, the data is already up-to-date. What we
// still need to mirror from addData's tail (without the destructive
// clear() at the head):
//   - `_overlayStore.updatePointPosition` — keeps overlay (e.g. trade
//     arrows) anchored to the right bars when bars get pushed.
//   - `_timeScaleStore.adjustVisibleRange` — refreshes the visible-bars
//     window so newly-pushed bars enter the rendered set.
//   - `_tooltipStore.recalculateCrosshair(true)` — re-projects crosshair
//     pixel position from its kept (timestamp,value) state. NOT clear.
//   - `_indicatorStore.calcInstance` — async recompute of indicators.
//   - `_chart.adjustPaneViewport` — final layout + redraw.
//
// Path (KLineChart 9.8.10 minified): `chart._chartStore._chart` is the
// inner ChartImp. Pinned to this version, feature-detected anyway.
//
// Returns true on the fast path, false if any of the private hooks are
// missing (caller falls back to applyNewData).
let _adjustPaneViewportProbed = false;
function _redrawTickInPlace(barsAdded) {
  const chart = Replay.chart;
  const cs = chart && chart._chartStore;
  if (!cs) return false;
  const inner = cs._chart;
  const ok = inner && typeof inner.adjustPaneViewport === 'function';
  if (!_adjustPaneViewportProbed) {
    _adjustPaneViewportProbed = true;
    try {
      console.log('[replay-redraw] private path ' + (ok ? 'OK' : 'NOT FOUND, falling back to applyNewData'));
    } catch (e) { /* ignore */ }
  }
  if (!ok) return false;
  // The in-place path only redraws: it relies on the chart still holding
  // Replay.displayBars itself. If anything swapped the chart's data array
  // (e.g. a lazy-load prepend, which concat()s a new one), every tick would
  // mutate an array the chart no longer shows — main chart frozen while the
  // replay and the multi-TF panes keep going. Report "not handled" so the
  // caller's applyNewData(Replay.displayBars) re-binds it.
  if (chart.getDataList && chart.getDataList() !== Replay.displayBars) return false;
  try {
    // Match addData(...)'s tail. `a` (added count) is 1 when we pushed
    // a placeholder this tick, 0 for in-place same-bar mutation. The
    // overlayStore uses it to shift overlays when bars are appended at
    // the right edge.
    const a = typeof barsAdded === 'number' ? barsAdded : (barsAdded ? 1 : 0);
    if (cs._overlayStore && typeof cs._overlayStore.updatePointPosition === 'function') {
      try { cs._overlayStore.updatePointPosition(a, undefined); } catch (e) {}
    }
    if (cs._timeScaleStore && typeof cs._timeScaleStore.adjustVisibleRange === 'function') {
      try { cs._timeScaleStore.adjustVisibleRange(); } catch (e) {}
    }
    if (cs._tooltipStore && typeof cs._tooltipStore.recalculateCrosshair === 'function') {
      try { cs._tooltipStore.recalculateCrosshair(true); } catch (e) {}
    }
    if (cs._indicatorStore && typeof cs._indicatorStore.calcInstance === 'function') {
      // Fire and forget — async, return value (Promise) ignored.
      try { cs._indicatorStore.calcInstance(); } catch (e) {}
    }
    inner.adjustPaneViewport(false, true, true, true);
    return true;
  } catch (e) { return false; }
}

// Bump Replay.maxCursorTs to the current cursor if the cursor moved forward.
// Called after every cursor mutation (forward tick, pick, stepBack restore,
// setCursorAtTimestamp). Backward jumps no-op because of the > check.
// Spec: branching-replay-spec §3.2.3 — see `Replay.maxCursorTs` field doc.
function _bumpMaxCursorTs() {
  const ts = Replay.cursorTimestamp;
  if (!Number.isFinite(ts)) return;
  if (Replay.maxCursorTs == null || ts > Replay.maxCursorTs) {
    Replay.maxCursorTs = ts;
  }
}

// Build `count` placeholder bars starting at display-bar index `fromIdx`.
// Each placeholder: valid timestamp + OHLC all equal to Replay.placeholderFillPrice
// (invisible candle, valid Y-axis math). Tagged with `_placeholder: true`.
function makeFutureSlots(fromIdx, count) {
  const slots = [];
  const base = Replay.baseBars;
  const tfMs = Replay.displayTfMs || 60000;
  const fillPrice = Replay.placeholderFillPrice || 0;
  // Stretched range so KLineChart's Y-axis autoscale stays stable when
  // the user pans into the placeholder zone (see `_computePlaceholderRange`).
  // Body is still flat (open === close === fillPrice) so visually the
  // placeholder reads as a thin horizontal line; wicks reach to phHigh /
  // phLow but are styled invisible during replay via _hidePlaceholderWicks.
  const phHigh = Number.isFinite(Replay.placeholderHigh) ? Replay.placeholderHigh : fillPrice;
  const phLow  = Number.isFinite(Replay.placeholderLow)  ? Replay.placeholderLow  : fillPrice;
  let lastTs = null;
  for (let i = 0; i < count; i++) {
    const absIdx = fromIdx + i;
    let ts;
    if (base[absIdx]) {
      ts = base[absIdx].timestamp;
    } else {
      if (lastTs == null) {
        lastTs = (base[base.length - 1] ? base[base.length - 1].timestamp : Date.now())
                 + (absIdx - base.length + 1) * tfMs;
        ts = lastTs;
      } else {
        lastTs += tfMs;
        ts = lastTs;
      }
    }
    slots.push({
      timestamp: ts,
      open: fillPrice, close: fillPrice,
      high: phHigh,    low: phLow,
      volume: 0,
      _placeholder: true,
    });
  }
  return slots;
}

// Is this a placeholder we made ourselves (vs. a real bar or partial)?
function isPlaceholderBar(bar) {
  return !bar || bar._placeholder === true;
}

// ---- Helpers ----
// TF convention: no suffix / "min" = minutes; s = second; m = month; h = hour; d = day; w = week.
function parseTfMs(tf) {
  if (tf === 'tick') return SUB_TICK_MS;
  const m = String(tf).match(/^(\d+)(min|[smhdw])?$/i);
  if (!m) return 60000;
  const n = parseInt(m[1], 10);
  const unit = (m[2] || 'min').toLowerCase();
  const unitMs = {
    s:   1000,
    min: 60000,
    m:   30 * 86400000,   // 1 month ≈ 30 days (approximation for UI math)
    h:   3600000,
    d:   86400000,
    w:   7 * 86400000,
  };
  return n * (unitMs[unit] || 60000);
}

function tickIntervalMs() {
  // 實際時間 on bar sub-TFs: one paced step per its real duration
  // (tick mode handles it via speed = 1 on the sim clock).
  if (Replay.realTime) return Math.max(20, _referenceSubTfMs());
  return Math.max(20, Math.floor(1000 / Replay.speed));
}

/** The pacing (real-time-per-simulated-time) the user actually wants,
 *  in ms — Replay._paceTfMs if they've manually picked a sub-tick this
 *  session, else the OLD pre-pane-aware default (largest ALL_SUB_TFS
 *  candidate <= the display bar's own TF — same rule syncSubTfOptions
 *  used before it became pane-aware), so out-of-the-box pacing feels
 *  identical to before panes existed. */
function _referenceSubTfMs() {
  if (Number.isFinite(Replay._paceTfMs) && Replay._paceTfMs > 0) return Replay._paceTfMs;
  const dispMs = Replay.displayTfMs || Replay.subTfMs;
  let best = null;
  for (const tf of ALL_SUB_TFS) {
    const ms = parseTfMs(tf);
    if (ms > dispMs) break;
    best = ms;
  }
  return best || Replay.subTfMs;
}

/** How many Replay.subTfMs-sized ticks to fire per play() interval so
 *  real-time pacing matches _referenceSubTfMs() even when auto-align
 *  forced Replay.subTf finer than that for a pane's sake — e.g. a 1min
 *  pane forces subTf="1" while the reference pacing is "3": 3 one-
 *  minute ticks fire per interval, each processed as its OWN precise
 *  sub-bar (not a synthetic 3-minute aggregate), so fills still land on
 *  the exact minute while playback doesn't visibly slow down. */
function _ticksPerStep() {
  if (!Number.isFinite(Replay.subTfMs) || Replay.subTfMs <= 0) return 1;
  return Math.max(1, Math.round(_referenceSubTfMs() / Replay.subTfMs));
}

/** setInterval target for play() — replaces a bare `tick` reference so
 *  multiple sub-ticks can fire per interval (see _ticksPerStep). Bails
 *  out of the batch early if pause() fired mid-loop (ran out of
 *  sub-bars, or the user hit pause / exited) rather than pushing
 *  further ticks into a replay that's no longer playing. */
function _tickBatch() {
  const n = _ticksPerStep();
  for (let i = 0; i < n; i++) {
    if (!Replay.playing) break;
    tick();
  }
}

function tsToISO(ms) {
  return new Date(ms).toISOString();
}

async function fetchSubBars(tf, startMs, endMs) {
  const params = new URLSearchParams({
    tf,
    start: tsToISO(startMs),
    end: tsToISO(endMs),
  });
  // Follow App.currentSymbol so replay stays on the right instrument —
  // otherwise the backend falls back to the first-loaded symbol (NQ1) and
  // timestamps don't line up, making tick() / stepBack() silently no-op.
  const symbol = window.App && window.App.currentSymbol;
  if (symbol) params.set('symbol', symbol);
  if (window.Sessions) window.Sessions.apply(params, symbol);
  const r = await fetch(`/api/ohlcv?${params}`);
  if (!r.ok) throw new Error('sub-bar fetch failed');
  return r.json();
}

// ---- Tick stream loading ----
// Trading days with a tick file, per symbol (+ session view): [{day, start,
// end}]. Fetched once per key per page load (enough to enable/disable 逐筆).
const _tickCoverage = {};
function _covKey(symbol) {
  const s = window.Sessions ? window.Sessions.param(symbol) : '';
  return s ? `${symbol}@${s}` : symbol;
}
async function _ensureTickCoverage(symbol) {
  symbol = symbol || (window.App && window.App.currentSymbol);
  const key = symbol && _covKey(symbol);
  if (!symbol || _tickCoverage[key]) return _tickCoverage[key] || [];
  try {
    const q = new URLSearchParams({ symbol });
    if (window.Sessions) window.Sessions.apply(q, symbol);
    const r = await fetch(`/api/tick_coverage?${q}`);
    _tickCoverage[key] = r.ok ? await r.json() : [];
  } catch (e) { _tickCoverage[key] = []; }
  return _tickCoverage[key];
}
function _hasTickData() {
  const sym = window.App && window.App.currentSymbol;
  const c = sym && _tickCoverage[_covKey(sym)];
  return !!(c && c.length);
}

/** One chunk of the hybrid tick / 1-min stream from `startMs` (inclusive),
 *  expanded from the server's columnar form into sub-bar objects. */
async function _fetchTickStream(startMs, endMs) {
  const params = new URLSearchParams({
    start: String(Math.round(startMs)),
    max_items: String(TICK_STREAM_CHUNK),
  });
  if (Number.isFinite(endMs)) params.set('end', String(Math.round(endMs)));
  const symbol = window.App && window.App.currentSymbol;
  if (symbol) params.set('symbol', symbol);
  if (window.Sessions) window.Sessions.apply(params, symbol);
  const r = await fetch(`/api/replay_stream?${params}`);
  if (!r.ok) throw new Error('tick stream fetch failed');
  const d = await r.json();
  // Seconds charts shade 1-min fallback bars (app.js CvFallbackShade keys
  // off bar.fb); on minute+ charts no bar carries fb, so neither do these.
  const markFb = _isSecondsTf(window.App && window.App.currentTF);
  const n = d.ts.length;
  const items = new Array(n);
  for (let i = 0; i < n; i++) {
    const it = { timestamp: d.ts[i], open: d.o[i], high: d.h[i], low: d.l[i],
                 close: d.c[i], volume: d.v[i] };
    if (markFb) it.fb = d.k[i];
    items[i] = it;
  }
  return { items, segments: d.segments || [], next: d.truncated_at };
}

/** Sub-bars from `startMs` for the current Replay.subTf: the tick stream in
 *  tick mode (one chunk), else the classic /api/ohlcv sub-TF bars. */
async function _loadSubBars(startMs, endMs) {
  if (_isTickMode()) return _fetchTickStream(startMs, endMs);
  return { items: await fetchSubBars(Replay.subTf, startMs, endMs), segments: null, next: null };
}

/** Install a freshly loaded sub-bar set (cursor reset / re-pick). Bumps the
 *  stream generation so an in-flight prefetch for the OLD set is dropped. */
function _commitSubBars(res) {
  Replay.subBars = res ? res.items : [];
  Replay.subSegments = res ? res.segments : null;
  Replay._streamNext = res ? res.next : null;
  Replay._streamGen = (Replay._streamGen || 0) + 1;
  Replay.cursorIdx = 0;
}

function _streamHasMore() {
  return _isTickMode() && Replay._streamNext != null;
}

/** Background-load the next tick chunk once ~80% of the current one is
 *  played. Drops already-played items (keeping what step-back's history
 *  still indexes) so a long session doesn't grow without bound. */
let _prefetchPromise = null;
function _maybePrefetch(force) {
  if (!_streamHasMore() || _prefetchPromise) return _prefetchPromise;
  const left = Replay.subBars.length - Replay.cursorIdx;
  if (!force && left > Math.max(2000, Replay.subBars.length * 0.2)) return null;
  const gen = Replay._streamGen;
  const from = Replay._streamNext;
  const endMs = Replay.baseBars.length
    ? Replay.baseBars[Replay.baseBars.length - 1].timestamp + Replay.displayTfMs : undefined;
  _prefetchPromise = (async () => {
    try {
      const res = await _fetchTickStream(from, endMs);
      if (gen !== Replay._streamGen || !_isTickMode() || !Replay.active) return;
      const hist = Replay.tickHistory;
      const oldestNeeded = hist.length ? hist[0].cursorIdx : Replay.cursorIdx;
      // Keep one played item before the cursor: SimController._pausedFillTs
      // reads subBars[cursorIdx - 1].
      const drop = Math.max(0, Math.min(oldestNeeded, Replay.cursorIdx - 1));
      if (drop > 0) for (const h of hist) h.cursorIdx -= drop;
      Replay.subBars = Replay.subBars.slice(drop).concat(res.items);
      Replay.cursorIdx -= drop;
      const segs = (Replay.subSegments || []).concat(res.segments);
      const merged = [];
      for (const sg of segs) {
        const last = merged[merged.length - 1];
        if (last && last.src === sg.src && last.end >= sg.start) last.end = Math.max(last.end, sg.end);
        else merged.push({ ...sg });
      }
      Replay.subSegments = merged;
      Replay._streamNext = res.next;
    } catch (e) {
      console.error('[tick-replay] prefetch failed', e);
    } finally {
      _prefetchPromise = null;
    }
  })();
  return _prefetchPromise;
}

/** 'tick' | '1m' | null — which feed drives the replay at `ts`. */
function _feedSrcAt(ts) {
  const segs = Replay.subSegments;
  if (!segs || !Number.isFinite(ts)) return null;
  for (const sg of segs) if (ts >= sg.start && ts < sg.end) return sg.src;
  return null;
}

// ---- Persistent save/restore (per layout × symbol) ---------------------
// Saved state at user_data/layouts/<layoutId>/replay/<symbol>.json:
//   { cursorTimestamp, tf, subTf, savedAt }
// localStorage is cache only — backend is source of truth.
function _replayKey(symbol, layoutId) {
  const sym = symbol || 'default';
  const lid = layoutId || (window.App && window.App.currentLayoutId) || 'default';
  return `chart_viewer_replay_v2_${lid}_${sym}`;
}
function _layoutId(lid) { return lid || (window.App && window.App.currentLayoutId); }

function saveReplayState(symbol, state, layoutId) {
  if (!symbol) return;
  const lid = _layoutId(layoutId);
  try { localStorage.setItem(_replayKey(symbol, lid), JSON.stringify(state)); } catch (e) {}
  if (!lid) return;
  // Fire-and-forget — backend is best-effort.
  fetch(`/api/replay?layout=${encodeURIComponent(lid)}&symbol=${encodeURIComponent(symbol)}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(state),
  }).catch(() => {});
}

// Force-refresh the mini chart immediately after a replay-cursor
// mutation. Without this, the mini relied on its rAF dirty-check to
// notice that displayBars had changed; that's enough at idle but
// breaks during active ticking (held . key / play 5x):
//
//   1. main.applyNewData adds a bar         → main length = N+1
//   2. main.scrollToDataIndex(cursor + 5)   → fires onScroll
//   3. Our onScroll mirror runs scrollByDistance on the mini, but
//      the mini still has dataLength = N because its _applyData
//      hasn't fired yet (rAF detection lag) — the mini scrolls
//      past its own dataset.
//   4. Next rAF, _maybeRefreshData notices and calls _applyData,
//      which reapplies + _syncFromMain... but step 3 already
//      pushed the mini into a junk position. User sees the K-bars
//      jitter / shift on every tick.
//
// Calling refreshData() explicitly at the same hook points as
// _markReplayDirty (the 4 cursor mutators) puts mini's applyNewData
// + _syncFromMain INSIDE the same call stack as the main mutation,
// before any rAF runs. The rAF dirty-check stays as a safety net for
// non-replay paths.
function _refreshMini() {
  const M = window.MiniChart;
  if (M && M.refreshData) {
    try { M.refreshData(); } catch (e) { /* ignore */ }
  }
}

// Debounced auto-save of the live replay cursor. Called after every
// mutation that changes Replay.cursorTimestamp (pick, tick, stepBack,
// setCursorAtTimestamp). Without this, the saved snapshot only updated
// on exit-replay → user F5'd mid-session and the resume dialog
// brought them back to a stale cursor.
//
// 250ms debounce coalesces fast-tick streams (period key held / play
// mode at 5x) into a single PUT. exitReplay still calls saveReplayState
// directly to guarantee one final write before teardown.
let _replaySaveTimer = null;
function _markReplayDirty() {
  if (!Replay.active) return;
  if (!window.App || !window.App.currentSymbol) return;
  if (_replaySaveTimer != null) clearTimeout(_replaySaveTimer);
  _replaySaveTimer = setTimeout(() => {
    _replaySaveTimer = null;
    if (!Replay.active) return;
    if (!Replay.cursorTimestamp) return;
    saveReplayState(window.App.currentSymbol, {
      cursorTimestamp: Replay.cursorTimestamp,
      tf: window.App.currentTF,
      subTf: Replay.subTf,
      savedAt: Date.now(),
    });
  }, 250);
}

// Synchronous read from cache — used on symbol-switch auto-restore path.
function loadReplayState(symbol, layoutId) {
  if (!symbol) return null;
  const lid = _layoutId(layoutId);
  try {
    const raw = localStorage.getItem(_replayKey(symbol, lid));
    return raw ? JSON.parse(raw) : null;
  } catch (e) { return null; }
}

// Async read from backend — used by enterReplay() to get authoritative state.
async function loadReplayStateAsync(symbol, layoutId) {
  if (!symbol) return null;
  const lid = _layoutId(layoutId);
  if (!lid) return loadReplayState(symbol);
  try {
    const r = await fetch(`/api/replay?layout=${encodeURIComponent(lid)}&symbol=${encodeURIComponent(symbol)}`);
    if (r.ok) {
      const j = await r.json();
      if (j && typeof j === 'object' && j.cursorTimestamp) {
        // Refresh cache.
        try { localStorage.setItem(_replayKey(symbol, lid), JSON.stringify(j)); } catch (e) {}
        return j;
      }
    }
  } catch (e) { /* fall back to cache */ }
  return loadReplayState(symbol, lid);
}

function clearReplayState(symbol, layoutId) {
  if (!symbol) return;
  const lid = _layoutId(layoutId);
  try { localStorage.removeItem(_replayKey(symbol, lid)); } catch (e) {}
  if (!lid) return;
  fetch(`/api/replay?layout=${encodeURIComponent(lid)}&symbol=${encodeURIComponent(symbol)}`, {
    method: 'DELETE',
  }).catch(() => {});
}

// ---- Generic modal helper --------------------------------------------
// Returns a Promise that resolves with one of: 'primary', 'secondary', 'close'.
function showReplayDialog({ title, body, showCheckbox = false, checkboxLabel,
                            primaryLabel, secondaryLabel }) {
  // Default checkbox label resolves at call time so language flips
  // before reopen show the new locale's "Save this session".
  if (checkboxLabel == null) {
    checkboxLabel = (window.I18n && window.I18n.t)
      ? window.I18n.t('replay.dlgSaveSession') : '儲存此重播';
  }
  return new Promise((resolve) => {
    const dlg = document.getElementById('replay-dialog');
    document.getElementById('rd-title').textContent = title;
    document.getElementById('rd-body').textContent = body;
    document.getElementById('rd-options').classList.toggle('hidden', !showCheckbox);
    if (showCheckbox) {
      document.querySelector('#rd-options label').lastChild.nodeValue = ' ' + checkboxLabel;
    }
    const primary = document.getElementById('rd-btn-primary');
    const secondary = document.getElementById('rd-btn-secondary');
    const closeBtn = document.getElementById('rd-close');
    primary.textContent = primaryLabel;
    secondary.textContent = secondaryLabel;

    const cleanup = () => {
      dlg.classList.add('hidden');
      primary.removeEventListener('click', onP);
      secondary.removeEventListener('click', onS);
      closeBtn.removeEventListener('click', onC);
      dlg.querySelector('.rd-backdrop').removeEventListener('click', onC);
    };
    const onP = () => {
      const save = showCheckbox ? document.getElementById('rd-save').checked : false;
      cleanup();
      resolve({ choice: 'primary', save });
    };
    const onS = () => { cleanup(); resolve({ choice: 'secondary' }); };
    const onC = () => { cleanup(); resolve({ choice: 'close' }); };

    primary.addEventListener('click', onP);
    secondary.addEventListener('click', onS);
    closeBtn.addEventListener('click', onC);
    dlg.querySelector('.rd-backdrop').addEventListener('click', onC);

    if (showCheckbox) {
      document.getElementById('rd-save').checked = true;
    }
    dlg.classList.remove('hidden');
  });
}

// ---- Mode toggle ----
async function enterReplay(opts = {}) {
  const App = window.App;
  if (!App || !App.currentBars.length) return;

  // If we have a saved replay for this symbol AND this call isn't already
  // a forced-restart, ask the user whether to continue or restart. Use the
  // async (server) loader so saves from other browsers/sessions show up too.
  const symbol = App.currentSymbol;
  const saved = await loadReplayStateAsync(symbol);
  let restoreCursor = null;
  if (saved && saved.cursorTimestamp && !opts.skipContinue) {
    const t_ = (k) => (window.I18n && window.I18n.t) ? window.I18n.t(k) : k;
    const res = await showReplayDialog({
      title: t_('replay.dlgResumeTitle'),
      body:  t_('replay.dlgResumeBody'),
      primaryLabel:   t_('replay.dlgResumeContinue'),
      secondaryLabel: t_('replay.dlgResumeRestart'),
    });
    if (res.choice === 'primary') {
      restoreCursor = saved;
    } else if (res.choice === 'secondary') {
      clearReplayState(symbol);
    } else {
      // User dismissed — bail out without entering replay.
      return;
    }
  }

  Replay.baseBars = App.currentBars.slice();
  Replay.displayBars = Replay.baseBars.slice();   // start with full data, no cursor yet
  Replay.subBars = [];
  Replay.cursorIdx = 0;
  Replay.cursorTimestamp = null;
  Replay.maxCursorTs = null;       // §3.2.3 — fresh session, no future seen yet
  Replay.inProgressBar = null;
  Replay.tickHistory = [];
  Replay.displayTfMs = parseTfMs(App.currentTF);

  // Sub-TF dropdown: syncSubTfOptions already auto-selects the best TF
  // for whatever multi-timeframe panes are open (see _autoPickSubTf) —
  // a saved subTf from a PRIOR session only overrides that when no
  // panes are open now (a saved preference is fine with nothing to get
  // wrong; with panes open, correctness for what's on screen NOW wins
  // over a stale saved value that predates them).
  await _ensureTickCoverage(symbol);
  syncSubTfOptions(App.currentTF);
  if (restoreCursor && restoreCursor.subTf === 'tick') {
    _selectTickIf(true);
  } else if (restoreCursor && restoreCursor.subTf && !_finestPaneMs()) {
    const sel = document.getElementById('rep-subtf');
    if (sel && [...sel.options].some(o => o.value === restoreCursor.subTf)) {
      sel.value = restoreCursor.subTf;
    }
  }
  Replay.subTf = document.getElementById('rep-subtf').value;
  Replay.subTfMs = parseTfMs(Replay.subTf);

  Replay.active = true;
  document.getElementById('replay-bar').classList.remove('hidden');
  document.getElementById('btn-replay').classList.add('active');

  const status = document.getElementById('rep-status');
  if (restoreCursor) {
    // Set the cursor to the saved timestamp — same path as step-back's
    // rewind-past-pick flow, which handles both exact-bar and mid-bar cases.
    await setCursorAtTimestamp(restoreCursor.cursorTimestamp);
    Replay.pickTs = Replay.cursorTimestamp;   // replay start point (Tick Path 連續 mode)
  } else if (status) {
    status.textContent = (window.I18n && window.I18n.t)
      ? window.I18n.t('replay.statusPickFirst')
      : '請按「選擇K線」並點擊圖表設定起點';
  }
  updateStatus();
}

// Sub-TF options: include all TFs <= display TF, default to display TF.
// Minutes use plain digits (no suffix, TradingView convention).
const ALL_SUB_TFS = ['1', '3', '5', '15', '30', '1h', '4h', '1d'];
function formatSubTfLabel(tf) {
  if (tf === 'tick') return (window.I18n && window.I18n.t) ? window.I18n.t('replay.subTfTick') : '逐筆';
  const m = tf.match(/^(\d+)([a-z]?)$/i);
  if (!m) return tf;
  return m[1] + (m[2] ? m[2].toUpperCase() : '');
}

/** Finest TF currently open across pane_manager.js's multi-timeframe
 *  panes, in ms — or null when multi-pane is off / has no panes.
 *  Main-chart-only replay never needs this (getLatestBar() already
 *  matches main's own TF exactly); it's specifically for the "fill
 *  timestamp only as precise as the sub-tick" limit documented on
 *  sim_panel.js's onReplayTick / this file's own tick() call site. */
function _finestPaneMs() {
  const PM = window.PaneManager;
  if (!PM || !PM.active || !Array.isArray(PM.panes) || !PM.panes.length) return null;
  let min = Infinity;
  for (const p of PM.panes) {
    const ms = parseTfMs(p.tf);
    if (Number.isFinite(ms) && ms > 0 && ms < min) min = ms;
  }
  return Number.isFinite(min) ? min : null;
}

/** Auto-pick the sub-tick TF string that gives every open pane full
 *  fill-time precision, per the user's own rule: prefer the LARGEST
 *  candidate that still evenly divides the finest open pane's TF (so
 *  ticking doesn't run needlessly fine when a coarser granularity
 *  already has full precision for every pane — e.g. panes at 5m/15m
 *  only need a 5m sub-tick, not 1m); fall back to the finest available
 *  candidate ('1', which divides every integer-minute TF) when nothing
 *  divides evenly. Never coarser than `displayTf` itself (a sub-tick
 *  finer than the display bar is meaningless — same cap
 *  syncSubTfOptions already enforced). With no panes open, this
 *  degrades to "prefer displayTf itself, else finest" — the previous
 *  default behavior. */
function _isSecondsTf(tf) { return /^\d+s$/i.test(String(tf || '')); }

function _autoPickSubTf(displayTf) {
  if (_isSecondsTf(displayTf)) return displayTf;   // see syncSubTfOptions
  const dispMs = parseTfMs(displayTf);
  const paneMs = _finestPaneMs();
  let targetMs = paneMs != null ? Math.min(paneMs, dispMs) : dispMs;
  // A picked pace FINER than that (e.g. 1 on a 5m chart, no panes) must
  // also refine the precision — pace can only batch ticks, never split
  // them, so precision 5 + pace 1 stepped whole 5m bars.
  const pace = Replay._paceTfMs;
  if (Number.isFinite(pace) && pace > 0 && pace < targetMs) targetMs = pace;
  let best = null;
  for (const tf of ALL_SUB_TFS) {
    const ms = parseTfMs(tf);
    if (ms > dispMs) break;                          // never coarser than the display bar
    if (ms <= targetMs && targetMs % ms === 0) best = tf;   // keep the LARGEST that still divides evenly
  }
  return best || '1';
}

/** Commit a sub-tick PRECISION change while replay is active:
 *  Replay.subTf/subTfMs, pauses, re-fetches sub-bars. Deliberately does
 *  NOT touch the dropdown's own displayed value (`sel.value`) — the
 *  dropdown represents PACING (Replay._paceTfMs), a separate concept
 *  from actual simulation precision, and the two are allowed to
 *  diverge (e.g. dropdown shows "3" for pacing feel while Replay.subTf
 *  stays "1" because a pane needs that precision). Only
 *  syncSubTfOptions (rebuild time — entering replay / display-TF
 *  change) sets the dropdown's shown value. Shared by the dropdown's
 *  own change handler and autoAlignSubTf() below so both paths behave
 *  identically. No-op if `tf` isn't a currently-valid option (e.g.
 *  coarser than the display bar) or already the active value. */
async function _applySubTf(tf) {
  const sel = document.getElementById('rep-subtf');
  if (!sel || !Replay.active) return;
  if (![...sel.options].some(o => o.value === tf)) return;
  if (tf === Replay.subTf) return;
  const leavingTick = Replay.subTf === 'tick';
  const unit = _tickStepMs();
  Replay.subTf = tf;
  Replay.subTfMs = parseTfMs(tf);
  pause();
  // Tick → bars mid-minute: bar sub-TFs can only resume on a whole minute,
  // so rebuild the partial from the boundary (re-plays < 1 minute).
  if (leavingTick && Number.isFinite(Replay.cursorTimestamp)
      && Replay.cursorTimestamp % unit !== 0) {
    // applyNewData inside setCursorAtTimestamp snaps the view to the right
    // edge (all placeholders → "bars vanished"); keep the user's view the
    // way stepBack's rebuild path does.
    const vis = Replay.chart.getVisibleRange && Replay.chart.getVisibleRange();
    const barBefore = Replay.cursorBarIdx;
    await setCursorAtTimestamp(Math.floor(Replay.cursorTimestamp / unit) * unit, { snapView: false });
    if (vis && Number.isFinite(vis.to)) _setViewRightAt(Replay.chart, vis.to + (Replay.cursorBarIdx - barBefore));
    // Drop the leftover tick stream (it's stale anyway; the next forward step
    // refetches 1-min sub-bars) so the status doesn't count ~10^5 ticks.
    _commitSubBars(null);
    Replay._subBarsStale = true;
    updateStatus();
    return;
  }
  // Re-fetch sub-bars using new sub-TF but KEEP cursorTimestamp + inProgressBar
  // (partial bar stays as-is, ticks will aggregate into it).
  await refreshSubBars();
}

function syncSubTfOptions(displayTf) {
  const sel = document.getElementById('rep-subtf');
  if (!sel) return;
  const dispMs = parseTfMs(displayTf);
  const autoPick = _autoPickSubTf(displayTf);
  sel.innerHTML = '';
  // 逐筆 (tick replay) — never auto-picked (heavy); disabled when this
  // symbol has no tick files at all.
  {
    const opt = document.createElement('option');
    opt.value = 'tick';
    opt.textContent = formatSubTfLabel('tick');
    if (!_hasTickData()) {
      opt.disabled = true;
      opt.title = (window.I18n && window.I18n.t) ? window.I18n.t('replay.tickNoData') : '此商品沒有 tick 資料';
    }
    sel.appendChild(opt);
  }
  // Seconds display TF (spec §11.3): every candidate in ALL_SUB_TFS is
  // coarser than the display bar, and stepping 1-min sub-bars would stamp
  // each minute onto the next seconds slot. The only valid driver is the
  // display TF itself (its fallback minutes already sit on their own slot).
  if (_isSecondsTf(displayTf)) {
    const opt = document.createElement('option');
    opt.value = displayTf;
    opt.textContent = formatSubTfLabel(displayTf);
    opt.selected = true;
    sel.appendChild(opt);
    return;
  }
  for (const tf of ALL_SUB_TFS) {
    if (parseTfMs(tf) > dispMs) continue;
    const opt = document.createElement('option');
    opt.value = tf;
    opt.textContent = formatSubTfLabel(tf);
    if (tf === autoPick) opt.selected = true;
    sel.appendChild(opt);
  }
}

/** Re-select 逐筆 after a dropdown rebuild if `want` and it's enabled. */
function _selectTickIf(want) {
  if (!want) return false;
  const sel = document.getElementById('rep-subtf');
  const opt = sel && [...sel.options].find(o => o.value === 'tick');
  if (!opt || opt.disabled) return false;
  sel.value = 'tick';
  return true;
}

// User-triggered exit — shows the save/leave/stay dialog first.
async function exitReplay() {
  if (!Replay.active) { _doExitReplay(); return; }
  const App = window.App;
  const hasCursor = Number.isFinite(Replay.cursorTimestamp) && Replay.cursorTimestamp != null;
  // If user never picked a K-line, there's nothing worth saving — skip dialog.
  if (!hasCursor) { _doExitReplay(); return; }
  const t_ = (k) => (window.I18n && window.I18n.t) ? window.I18n.t(k) : k;
  const res = await showReplayDialog({
    title: t_('replay.dlgExitTitle'),
    body:  t_('replay.dlgExitBody'),
    showCheckbox: true,
    checkboxLabel: t_('replay.dlgSaveSession'),
    primaryLabel:   t_('replay.dlgExit'),
    secondaryLabel: t_('replay.dlgStay'),
  });
  if (res.choice !== 'primary') return;        // stay / close → do nothing
  if (res.save && App && App.currentSymbol) {
    saveReplayState(App.currentSymbol, {
      cursorTimestamp: Replay.cursorTimestamp,
      tf: App.currentTF,
      subTf: Replay.subTf,
      savedAt: Date.now(),
    });
  } else if (App && App.currentSymbol) {
    // Explicit "don't save" — drop any prior save too.
    clearReplayState(App.currentSymbol);
  }
  _doExitReplay();
}

// Actual teardown — called after the user confirms (or directly on error paths).
function _doExitReplay() {
  pause();
  _showPlaceholderWicks();         // restore noChange wick/border colors
  Replay.active = false;
  Replay.picking = false;
  Replay.cursorTimestamp = null;
  Replay.maxCursorTs = null;       // §3.2.3 — clear future-seen flag on exit
  Replay.cursorBarIdx = 0;
  _partialCache.binStart = null;   // clear partial cache
  _partialCache.mins = [];
  _removePickOverlays();            // defined below (pick-mode visuals)
  const pickBtn = document.getElementById('rep-pick-main');
  if (pickBtn) pickBtn.classList.remove('active');
  document.getElementById('replay-bar').classList.add('hidden');
  document.getElementById('btn-replay').classList.remove('active');
  // Restore full data (removes LOOKAHEAD placeholders automatically).
  const App = window.App;
  if (App && App.currentBars.length) {
    Replay.chart.applyNewData(App.currentBars, App.currentBars.length >= 2000);
  }
  try { Replay.chart.setOffsetRightDistance(0); } catch (e) {}
  if (window.Drawing && window.Drawing.reanchorOverlaysWithDataIndex && App) {
    window.Drawing.reanchorOverlaysWithDataIndex(App.currentBars);
  }
  // Unlike every other cursor-mutating path in this file, exit doesn't
  // route through updateStatus() (Replay.active is false, so its own
  // early-return skips the DOM text update) — pane_manager.js's hook
  // lives there, so it needs its own explicit call here to switch panes
  // back from replay-synced to independent live data.
  if (window.PaneManager && window.PaneManager.onReplayStatusUpdate) {
    window.PaneManager.onReplayStatusUpdate();
  }
}

// How much right-edge space is needed to render every overlay point past the
// cursor without horizontal compression. Computed from the overlay registry's
// max dataIndex vs the cursor position + barSpace.
function computeRequiredFog(displayBarIdx) {
  if (!window.Drawing || !window.Drawing.overlayRegistry) return Replay.FOG_PX;
  let maxIdx = displayBarIdx;
  for (const entry of window.Drawing.overlayRegistry.values()) {
    if (!entry.points) continue;
    for (const p of entry.points) {
      if (Number.isFinite(p.dataIndex) && p.dataIndex > maxIdx) maxIdx = p.dataIndex;
    }
  }
  const barsPast = Math.max(0, maxIdx - displayBarIdx);
  let barSpace = 8;
  try {
    const bs = Replay.chart.getBarSpace && Replay.chart.getBarSpace();
    barSpace = (typeof bs === 'object') ? (bs.bar || 8) : (bs || 8);
  } catch (e) {}
  // Small cushion so the rightmost glyph isn't flush to the edge.
  return Math.max(Replay.FOG_PX, Math.ceil(barsPast * barSpace) + 40);
}

async function setCursorAtBarIdx(displayBarIdx) {
  const cursorBar = Replay.baseBars[displayBarIdx];
  if (cursorBar) Replay.cursorTimestamp = cursorBar.timestamp;
  _bumpMaxCursorTs();
  Replay.tickHistory = [];
  Replay.inProgressBar = null;
  Replay.cursorBarIdx = displayBarIdx;

  // Fix the placeholder price to the last real bar's close — a single flat
  // line of invisible candles instead of a drifting doji scatter.
  const prevReal = Replay.baseBars[displayBarIdx - 1] || Replay.baseBars[displayBarIdx];
  Replay.placeholderFillPrice = (prevReal && Number.isFinite(prevReal.close))
    ? prevReal.close : 0;
  // Stretch placeholder high/low to recent real bars' range so Y-axis
  // autoscale stays stable when the user pans into placeholder territory.
  _computePlaceholderRange(displayBarIdx);
  _hidePlaceholderWicks();

  // New structure: real past bars + placeholder at cursor + placeholders for
  // EVERY remaining baseBar (plus LOOKAHEAD extra slots past the end). This
  // way any overlay whose points resolve to a baseBars dataIndex has a slot
  // in displayBars — otherwise KLineChart clamps the out-of-range point to
  // the last visible bar and the overlay "folds" onto a vertical line.
  const past = Replay.baseBars.slice(0, displayBarIdx);
  const placeholderCount =
    Math.max(1, Replay.baseBars.length - displayBarIdx) + LOOKAHEAD_BARS;
  const placeholders = makeFutureSlots(displayBarIdx, placeholderCount);
  Replay.displayBars = past.concat(placeholders);
  Replay.chart.applyNewData(Replay.displayBars);

  // No more fog — placeholders are IN the data, so offset-right can be tiny.
  try { Replay.chart.setOffsetRightDistance(40); } catch (e) {}

  // Scroll so the cursor bar sits 5 placeholders from the right edge —
  // TradingView convention (gives user breathing room to see what's next).
  try {
    if (Replay.chart.scrollToDataIndex) {
      Replay.chart.scrollToDataIndex(displayBarIdx + 5, 0);
    }
  } catch (e) { /* ignore */ }

  // Re-project every overlay's points with absolute dataIndex from baseBars.
  // Without dataIndex, KLineChart's timestamp→dataIndex binary search clamps
  // future-timestamp points to the last visible bar. With dataIndex set, the
  // coordinate math extrapolates them into the offset-right empty space.
  if (window.Drawing && window.Drawing.reanchorOverlaysWithDataIndex) {
    window.Drawing.reanchorOverlaysWithDataIndex(Replay.baseBars);
  }

  // Fetch sub-bars from cursor TS to end
  const startMs = Replay.baseBars[displayBarIdx].timestamp;
  const endMs = Replay.baseBars[Replay.baseBars.length - 1].timestamp + Replay.displayTfMs;
  try {
    _commitSubBars(await _loadSubBars(startMs, endMs));
  } catch (e) {
    console.error(e);
    _commitSubBars(null);
  }
  Replay._subBarsStale = false;
  updateStatus();
  _refreshMini();
  _markReplayDirty();
}

// Called by app.js when user switches TF while replay is active. Remap the
// cursor (a timestamp) onto the new TF's bars and re-apply the truncated view.
async function onTFChanged() {
  if (!Replay.active || !window.App) return;
  // A session switch (sessions.js) reloads through here too; its tick
  // coverage is keyed per session and must be known before the 逐筆 option
  // is re-synced, or tick mode silently drops to 1-min steps.
  await _ensureTickCoverage(window.App.currentSymbol);
  Replay.baseBars = window.App.currentBars.slice();
  Replay.displayTfMs = parseTfMs(window.App.currentTF);
  const wasTick = Replay.subTf === 'tick';
  syncSubTfOptions(window.App.currentTF);
  _selectTickIf(wasTick);
  Replay.subTf = document.getElementById('rep-subtf').value;
  Replay.subTfMs = parseTfMs(Replay.subTf);
  // Tick mode resumes on a step boundary (see setCursorAtTimestamp); a
  // mid-minute cursor would double-count that minute's prints.
  if ((wasTick || _isTickMode()) && Number.isFinite(Replay.cursorTimestamp)) {
    const u = Math.min(60000, Replay.displayTfMs || 60000);
    Replay.cursorTimestamp = Math.floor(Replay.cursorTimestamp / u) * u;
  }
  Replay.inProgressBar = null;
  Replay.tickHistory = [];      // clear undo stack — TF switch invalidates prior ticks
  _partialCache.binStart = null;     // TF change invalidates 1m cache (bin size changes)
  _partialCache.mins = [];
  pause();

  // No cursor picked yet → show full base bars, wait for pick
  if (!Replay.cursorTimestamp || !Replay.baseBars.length) {
    Replay.displayBars = Replay.baseBars.slice();
    Replay.subBars = [];
    Replay.cursorIdx = 0;
    Replay.chart.applyNewData(Replay.displayBars);
    updateStatus();
    return;
  }

  // Cursor outside the freshly-loaded recent window — or so far back that the
  // forward tail to the present is huge — → load a BOUNDED window AROUND the
  // cursor instead of giving up. This is the common case when the cursor was
  // picked on a coarse TF deep in the past (e.g. a 1D bar years back) and the
  // user then switches to a fine TF (15m) whose lazy-load window only covers
  // recent months: baseBars (the recent window) doesn't reach the cursor, so we
  // must NOT drop the cursor and dump the whole recent series. Mirrors the
  // deep-jump guard in setCursorAtTimestamp.
  {
    const bb = Replay.baseBars;
    let needWindow = Replay.cursorTimestamp < bb[0].timestamp
                  || Replay.cursorTimestamp > bb[bb.length - 1].timestamp;
    if (!needWindow) {
      let lo = 0, hi = bb.length - 1, at = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (bb[mid].timestamp <= Replay.cursorTimestamp) { at = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      if (bb.length - at > MAX_FORWARD_TAIL) needWindow = true;
    }
    if (needWindow) {
      const idx = await _loadHistoryWindowAround(Replay.cursorTimestamp);
      if (idx < 0) {
        // Genuinely no data around the cursor → fall back to a re-pick prompt.
        Replay.cursorTimestamp = null;
        Replay.displayBars = Replay.baseBars.slice();
        Replay.subBars = [];
        Replay.cursorIdx = 0;
        Replay.chart.applyNewData(Replay.displayBars);
        const status = document.getElementById('rep-status');
        if (status) status.textContent = (window.I18n && window.I18n.t)
          ? window.I18n.t('replay.statusOutOfTf')
          : '游標超出新 TF 範圍，請重新「選擇K線」';
        return;
      }
    }
  }

  // Find bar CONTAINING the cursor: largest idx where baseBars[idx].ts ≤ cursor
  let containIdx = -1;
  for (let i = 0; i < Replay.baseBars.length; i++) {
    if (Replay.baseBars[i].timestamp > Replay.cursorTimestamp) break;
    containIdx = i;
  }
  if (containIdx < 0) containIdx = 0;
  const containBar = Replay.baseBars[containIdx];

  if (containBar.timestamp === Replay.cursorTimestamp) {
    // Cursor aligns exactly with bar start → seed-bar treatment.
    await setCursorAtBarIdx(containIdx);
  } else {
    // Cursor falls INSIDE containBar → partial bar. Build placeholders for
    // every remaining baseBar so overlays with far-future dataIndex stay
    // rendered (see setCursorAtBarIdx for the same rationale).
    const past = Replay.baseBars.slice(0, containIdx);
    const partial = await buildPartialBar(containBar.timestamp, Replay.cursorTimestamp);
    const slots = makeFutureSlots(containIdx,
      Math.max(1, Replay.baseBars.length - containIdx) + LOOKAHEAD_BARS);
    if (partial) slots[0] = partial;
    Replay.displayBars = past.concat(slots);
    Replay.cursorBarIdx = containIdx;
    const prevReal = Replay.baseBars[containIdx - 1] || Replay.baseBars[containIdx];
    Replay.placeholderFillPrice = (prevReal && Number.isFinite(prevReal.close))
      ? prevReal.close : 0;
    Replay.inProgressBar = partial || null;
    Replay.chart.applyNewData(Replay.displayBars, true);
    try { Replay.chart.setOffsetRightDistance(40); } catch (e) {}
    try {
      if (Replay.chart.scrollToDataIndex) {
        _setViewRightAt(Replay.chart, containIdx + 5);
      }
    } catch (e) { /* ignore */ }
    if (window.Drawing && window.Drawing.reanchorOverlaysWithDataIndex) {
      window.Drawing.reanchorOverlaysWithDataIndex(Replay.baseBars);
    }

    // Fetch sub-bars from cursor onwards (exclusive start → cursor itself
    // is NOT replayed again because the partial already represents it).
    const startMs = Replay.cursorTimestamp;
    const endMs = Replay.baseBars[Replay.baseBars.length - 1].timestamp + Replay.displayTfMs;
    try {
      _commitSubBars(await _loadSubBars(startMs, endMs));
    } catch (e) {
      console.error(e);
      _commitSubBars(null);
    }
    Replay._subBarsStale = false;
    updateStatus();
  }
}

// Binary-search baseBars for the largest bar.timestamp ≤ ts.
// Used to determine which display-TF bar a sub-bar aggregates into. This
// works for ET-aligned daily/weekly TFs where Math.floor(ts/86400000) gives
// the wrong boundary (UTC midnight instead of ET midnight).
function findDisplayBarStart(ts) {
  const bars = Replay.baseBars;
  if (!bars.length) return null;
  let lo = 0, hi = bars.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].timestamp > ts) hi = mid - 1;
    else lo = mid + 1;
  }
  return hi >= 0 ? bars[hi].timestamp : null;
}

// ---- Tick (advance one sub-bar) ----
// Scroll so dataIndex `targetIdx` lands at the right edge of the view.
// KLineChart's scrollToDataIndex overshoots by ceil(offsetRightDistance /
// barSpace) bars in this build, so we do one feedback pass to correct.
function _setViewRightAt(chart, targetIdx) {
  if (!chart || !chart.scrollToDataIndex || !chart.getVisibleRange) return;
  try { chart.scrollToDataIndex(targetIdx, 0); } catch (e) { return; }
  const v1 = chart.getVisibleRange();
  if (v1 && typeof v1.to === 'number' && v1.to !== targetIdx) {
    const delta = v1.to - targetIdx;
    try { chart.scrollToDataIndex(targetIdx - delta, 0); } catch (e) {}
  }
}

// ---- Placeholder Y-range hint ----------------------------------------
// Placeholders previously had open=high=low=close=placeholderFillPrice
// (a single flat price). When the user panned far right into the
// placeholder area, KLineChart's Y-axis autoscale collapsed because
// every visible bar carried the same single price.
//
// Fix: stretch placeholder high/low to encompass the recent real bars'
// price range. The Y-axis autoscale now sees that range whenever
// placeholders are visible, so panning right keeps the price scale
// stable. Body still sits at placeholderFillPrice (open === close), so
// visually the placeholder is just a thin horizontal line at fillPrice
// — same as before. The wicks (low → fillPrice → high) would normally
// render as visible vertical lines, so we override the global
// `noChangeWickColor` and `noChangeBorderColor` to transparent during
// replay (restored on exit). Trade-off: real doji bars (open === close
// EXACTLY) lose their wick rendering during replay, but doji is rare
// in tick-derived OHLC data, so this is an acceptable cosmetic loss.
function _computePlaceholderRange(fromIdx) {
  const N = 50;                      // last N real bars define the range
  const start = Math.max(0, fromIdx - N);
  const base = Replay.baseBars;
  let hi = -Infinity, lo = Infinity;
  for (let i = start; i < fromIdx; i++) {
    const b = base[i];
    if (!b) continue;
    if (Number.isFinite(b.high) && b.high > hi) hi = b.high;
    if (Number.isFinite(b.low)  && b.low  < lo) lo = b.low;
  }
  const fill = Replay.placeholderFillPrice;
  Replay.placeholderHigh = Number.isFinite(hi) ? hi : fill;
  Replay.placeholderLow  = Number.isFinite(lo) ? lo : fill;
}

// The noChange wick colour is transparent during replay (placeholders, see above), which would also hide
// the wicks of REAL doji bars (open === close, high > low).  This indicator paints just those wicks back,
// leaving placeholders (bar._placeholder) alone.  Added with the hide, removed with the restore.
const DOJI_WICK_NAME = 'REPLAY_DOJI_WICK';
let _dojiWickRegistered = false;
function _registerDojiWick() {
  if (_dojiWickRegistered || typeof klinecharts === 'undefined') return;
  _dojiWickRegistered = true;
  try {
    klinecharts.registerIndicator({
      name: DOJI_WICK_NAME,
      shortName: '',
      series: 'price',
      figures: [],
      calc: (dataList) => new Array(dataList.length).fill(null),
      createTooltipDataSource: () => ({ name: '', calcParamsText: '', values: [] }),
      draw: ({ ctx, kLineDataList, visibleRange, xAxis, yAxis }) => {
        const from = Math.max(0, visibleRange.from - 1);
        const to = Math.min(kLineDataList.length - 1, visibleRange.to + 1);
        ctx.save();
        ctx.strokeStyle = '#888888';
        ctx.lineWidth = 1;
        for (let i = from; i <= to; i++) {
          const b = kLineDataList[i];
          if (!b || b._placeholder || !(b.high > b.low) || b.open !== b.close) continue;
          const x = Math.round(xAxis.convertToPixel(i)) + 0.5;
          ctx.beginPath();
          ctx.moveTo(x, yAxis.convertToPixel(b.high));
          ctx.lineTo(x, yAxis.convertToPixel(b.low));
          ctx.stroke();
        }
        ctx.restore();
        return false;
      },
    });
  } catch (e) { /* ignore */ }
}

let _candleStylesSaved = false;
function _hidePlaceholderWicks() {
  // Idempotent — only run once per replay session. Saved style snapshot
  // is restored on _doExitReplay via _showPlaceholderWicks.
  if (_candleStylesSaved || !Replay.chart || !Replay.chart.setStyles) return;
  _candleStylesSaved = true;
  _registerDojiWick();
  try { Replay.chart.createIndicator({ name: DOJI_WICK_NAME }, true, { id: 'candle_pane' }); } catch (e) { /* ignore */ }
  try {
    Replay.chart.setStyles({
      candle: {
        bar: {
          noChangeWickColor:   'rgba(0,0,0,0)',
          noChangeBorderColor: 'rgba(0,0,0,0)',
        },
      },
    });
  } catch (e) { /* ignore */ }
}
function _showPlaceholderWicks() {
  if (!_candleStylesSaved || !Replay.chart || !Replay.chart.setStyles) return;
  _candleStylesSaved = false;
  try { Replay.chart.removeIndicator('candle_pane', DOJI_WICK_NAME); } catch (e) { /* ignore */ }
  try {
    // KLineChart 9.x defaults for noChange*: gray '#888'. Restoring that
    // mirrors what the chart looked like before replay started. (The
    // app.js init doesn't set noChange* explicitly, so this is the
    // effective baseline.)
    Replay.chart.setStyles({
      candle: {
        bar: {
          noChangeWickColor:   '#888888',
          noChangeBorderColor: '#888888',
        },
      },
    });
  } catch (e) { /* ignore */ }
}

function tick() {
  if (!Replay.active) return;
  if (Replay.cursorIdx >= Replay.subBars.length) {
    // Tick mode: the chunk ran out but the stream goes on — the next chunk
    // is (being) fetched; callers wait for it rather than stopping.
    if (_streamHasMore()) { _maybePrefetch(true); return; }
    pause();
    return;
  }
  // Snapshot the visible range — applyNewData in this KLineChart build snaps
  // the view to the right edge, so we need to restore the user's zoom
  // position afterwards or the chart jumps forward on every tick.
  const _visBefore = Replay.chart.getVisibleRange && Replay.chart.getVisibleRange();
  const sub = Replay.subBars[Replay.cursorIdx];
  const isNewBar = _advanceOne(false);
  _afterAdvance(_visBefore, isNewBar ? 1 : 0, false, sub.timestamp);
}

/** Play `subBars` items while `shouldConsume(sub)` holds (at most `maxN`),
 *  matching orders on every item but redrawing ONCE at the end — the tick
 *  replay batch (spec §6/§7). Returns how many items were played. */
function _runTicks(shouldConsume, maxN) {
  if (!Replay.active) return 0;
  const _visBefore = Replay.chart.getVisibleRange && Replay.chart.getVisibleRange();
  let n = 0, added = 0, lastTs = null;
  while (n < maxN && Replay.cursorIdx < Replay.subBars.length) {
    const sub = Replay.subBars[Replay.cursorIdx];
    if (!shouldConsume(sub)) break;
    if (_advanceOne(true)) added++;
    lastTs = sub.timestamp;
    n++;
  }
  if (n) _afterAdvance(_visBefore, added, true, lastTs);
  if (_isTickMode()) _maybePrefetch(false);
  return n;
}

/** State half of a replay step: consume subBars[cursorIdx] into the
 *  display bars, record undo history, feed multi-TF panes, advance the
 *  cursor. Batched (tick mode) also runs the order matcher here, once per
 *  item, and defers every redraw to _afterAdvance. Returns isNewBar. */
function _advanceOne(batched) {
  const sub = Replay.subBars[Replay.cursorIdx++];
  const dispStart = findDisplayBarStart(sub.timestamp) ?? sub.timestamp;
  const curBar = Replay.displayBars[Replay.cursorBarIdx];
  const curTs = curBar ? curBar.timestamp : null;
  // "Same bar" when the sub-tick belongs to the bar currently at cursorBarIdx.
  // "New bar" when it belongs to a later display-bar slot — advance cursor.
  const isNewBar = curTs !== dispStart;

  Replay.tickHistory.push({
    cursorIdx: Replay.cursorIdx - 1,
    cursorTimestamp: Replay.cursorTimestamp,
    cursorBarIdx: Replay.cursorBarIdx,
    isNewBar,
    prevBar: curBar ? { ...curBar } : null,   // snapshot of cursorBarIdx BEFORE this tick
  });
  if (batched || _isTickMode()) {
    // Trim in bulk — shift() on a 60k array per print is O(n) each.
    const h = Replay.tickHistory;
    if (h.length > TICK_HISTORY_CAP_TICK + 2000) h.splice(0, h.length - TICK_HISTORY_CAP_TICK);
  } else if (Replay.tickHistory.length > TICK_HISTORY_CAP) Replay.tickHistory.shift();

  if (isNewBar) {
    // Advance cursor to next slot — it was a placeholder, now it becomes the
    // in-progress bar seeded with this sub-tick's OHLC.
    Replay.cursorBarIdx++;
    const newBar = {
      timestamp: dispStart,
      open: sub.open, high: sub.high, low: sub.low,
      close: sub.close, volume: sub.volume,
    };
    if (sub.fb != null) newBar.fb = sub.fb;   // seconds-TF fallback shading (app.js)
    Replay.displayBars[Replay.cursorBarIdx] = newBar;
    Replay.inProgressBar = newBar;
    // Maintain LOOKAHEAD: push one more placeholder at the end. Reuse the
    // fixed Replay.placeholderFillPrice + placeholderHigh/Low so all
    // placeholders stay at the same level visually (one flat line) AND
    // contribute the same Y-range hint (recent real bars' high/low) so
    // KLineChart's autoscale stays stable even when the user pans far
    // right into the placeholder zone.
    const lastBar = Replay.displayBars[Replay.displayBars.length - 1];
    const tfMs = Replay.displayTfMs || 60000;
    const nextTs = (lastBar ? lastBar.timestamp : dispStart) + tfMs;
    const fillPrice = Replay.placeholderFillPrice || newBar.close || 0;
    const phHigh = Number.isFinite(Replay.placeholderHigh) ? Replay.placeholderHigh : fillPrice;
    const phLow  = Number.isFinite(Replay.placeholderLow)  ? Replay.placeholderLow  : fillPrice;
    Replay.displayBars.push({
      timestamp: nextTs,
      open: fillPrice, close: fillPrice,
      high: phHigh,    low: phLow,
      volume: 0, _placeholder: true,
    });
  } else {
    // Same bar — aggregate or initialize placeholder in place.
    if (isPlaceholderBar(curBar)) {
      curBar.open = sub.open;
      curBar.high = sub.high;
      curBar.low  = sub.low;
      curBar.close = sub.close;
      curBar.volume = sub.volume;
      if (sub.fb != null) curBar.fb = sub.fb;
      delete curBar._placeholder;
    } else {
      curBar.high = Math.max(curBar.high, sub.high);
      curBar.low  = Math.min(curBar.low,  sub.low);
      curBar.close  = sub.close;
      curBar.volume = (curBar.volume || 0) + sub.volume;
    }
    Replay.inProgressBar = curBar;
  }

  // Multi-timeframe panes (pane_manager.js): live-aggregate this same
  // sub-tick into every pane whose own TF is coarse enough to make sense
  // of it. Fire-and-forget — pane_manager.js is fully responsible for
  // guarding against panes that aren't ready yet. Batched: aggregate now,
  // redraw in _afterAdvance (flushReplayTicks).
  if (window.PaneManager && window.PaneManager.onReplaySubTick) {
    window.PaneManager.onReplaySubTick(sub, batched);
  }

  const nextSub = Replay.subBars[Replay.cursorIdx];
  Replay.cursorTimestamp = nextSub ? nextSub.timestamp
    : (_streamHasMore() ? Replay._streamNext : sub.timestamp + Replay.subTfMs);
  _bumpMaxCursorTs();

  // Tick mode matches every print on its own (spec §7): the display bar
  // passed to processBar is cumulative up to THIS print, so a stop and a
  // target inside one minute fill in their real order.
  if (batched && window.SimController && window.SimController.engineStep) {
    window.SimController.engineStep(sub.timestamp);
  }
  return isNewBar;
}

/** Render half of a replay step (once per tick() / per tick-mode batch):
 *  chart redraw, panes, drawing re-anchor, sim UI, event log, view follow,
 *  status. `added` = display bars appended since the last render. */
function _afterAdvance(_visBefore, added, batched, lastTs) {
  // Tick-rate redraw: the data array is mutated in place, so we just need a
  // layout pass — NOT applyNewData(Init) which would wipe crosshair + reset
  // view (= flicker + drag-fight per tick).
  if (!_redrawTickInPlace(added)) {
    Replay.chart.applyNewData(Replay.displayBars, false);
  }
  if (batched && window.PaneManager && window.PaneManager.flushReplayTicks) {
    window.PaneManager.flushReplayTicks();
  }

  // After applyNewData KLineChart reindexes overlay points by timestamp. Any
  // point with a "future" timestamp (placeholders or past-end projections)
  // collapses onto the last real bar unless we re-inject absolute dataIndex.
  if (window.Drawing && window.Drawing.reanchorOverlaysWithDataIndex) {
    window.Drawing.reanchorOverlaysWithDataIndex(Replay.baseBars);
  }

  // Sim engine tick: feed the (now-updated) in-progress bar to the order
  // matcher so pending limits/stops fire intra-replay. Order matching
  // itself still runs against the cursor's coarse DISPLAY-TF bar (step 2
  // scope — the "step 7 sub-bar tick streaming" this comment used to
  // flag as future work) — that's deliberate, not just unfinished: it's
  // what makes a freshly-placed limit's one-full-bar defer window work
  // (processBar's own "fresh top-level limit" comment) and every
  // existing engine test assumes bar-granularity OHLC. What WAS missing
  // is display precision: a fill's filledAtBarTs got pinned to that
  // coarse bar's start regardless of which fine sub-tick actually
  // crossed the trigger, so multi-timeframe pane arrows (which floor-
  // lookup a bar by this timestamp) could land up to a full display-bar
  // early. Passing this sub-tick's own timestamp lets onReplayTick
  // sharpen just-filled orders' recorded time to it, without touching
  // whether/which orders fill.
  // Tick mode (batched) already matched every print in _advanceOne — here
  // it only refreshes the panel + overlays once for the whole batch.
  if (batched) {
    if (window.SimController && window.SimController.refreshUi) window.SimController.refreshUi();
  } else if (window.SimController && window.SimController.onReplayTick) {
    window.SimController.onReplayTick(lastTs);
  }

  // Event log: poll structural-event indicators for new entries. Same
  // wiring pattern as SimController — fire-and-forget, panel decides
  // whether to actually do work based on its open/closed state.
  if (window.EventLog && window.EventLog.onReplayTick) {
    window.EventLog.onReplayTick();
  }

  // View-follow logic: keep cursor visible when it's near the right edge,
  // otherwise let the user's pan position stand.
  //
  // Old (legacy applyNewData) path snapped view to far right on every tick
  // and we had to RESTORE either to follow-cursor or to user's pre-snap
  // pan. The new in-place redraw path doesn't snap view — we only need to
  // ACTIVELY follow when cursor is approaching the edge. The "cursor has
  // room → freeze" case becomes a no-op (view is already where user left it).
  //
  // `scrollToDataIndex(N)` in this KLineChart build overshoots by a few bars
  // (depends on offsetRightDistance / barSpace). _setViewRightAt corrects
  // with one feedback pass.
  if (_visBefore && Replay.chart.getVisibleRange && Replay.chart.scrollToDataIndex) {
    const _visAfter = Replay.chart.getVisibleRange();
    const FOLLOW_OFFSET = 5;
    const keepOffset = _visBefore.to - Replay.cursorBarIdx;
    // Follow only while the cursor is ON screen near the right edge and the
    // user isn't mid-drag. If they've panned back into history (cursor off
    // the right edge) leave the view alone — snapping back every tick is
    // what used to fight a drag during play.
    if (!_userDragging && keepOffset >= -2 && keepOffset < FOLLOW_OFFSET) {
      // Cursor near (or past) the right edge — scroll to keep it visible.
      _setViewRightAt(Replay.chart, Replay.cursorBarIdx + FOLLOW_OFFSET);
    } else if (_visAfter && _visAfter.from !== _visBefore.from) {
      // View drifted but cursor has room → restore user's pan position.
      // (Triggers on the legacy applyNewData fallback path; the in-place
      // redraw path leaves _visAfter.from === _visBefore.from so this is
      // a no-op.)
      _setViewRightAt(Replay.chart, _visBefore.to);
    }
  }

  updateStatus();
  _refreshMini();
  _markReplayDirty();
}

// ---- Step back (undo one tick or rewind past pick) ----
// Two modes:
//   - Fast path: if we have forward ticks in tickHistory, pop one.
//   - Slow path: once back at the pick position (tickHistory empty), keep
//     rewinding by moving the cursor back one subTf step — shrinks the
//     displayed history by one sub-bar / partial slice.

/** Predict where the cursor *would* land after stepBack runs. Used by
 *  the danger-zone check before showing the fork-or-discard modal so
 *  we know what cutoff to feed it. Returns the predicted cursor
 *  timestamp, or null if we can't determine it. */
function _predictPostStepCursorTs(byMinute) {
  if (_isTickMode() && (byMinute || !Replay.tickHistory.length)) return _tickStepBackTarget();
  if (Replay.tickHistory && Replay.tickHistory.length > 0) {
    return Replay.tickHistory[Replay.tickHistory.length - 1].cursorTimestamp;
  }
  if (Number.isFinite(Replay.cursorTimestamp) && Number.isFinite(Replay.subTfMs)) {
    return Replay.cursorTimestamp - Replay.subTfMs;
  }
  return null;
}

/** List trades on the ACTIVE branch that fall past `cutoffTs` —
 *  positions whose entry OR exit landed after the cutoff (the trade
 *  "exists in the danger zone"). Used by stepBack to decide whether
 *  to prompt the user. */
function _tradesAfterCutoff(cutoffTs) {
  if (!Number.isFinite(cutoffTs)) return [];
  const Eng = window.BranchEngine;
  if (!Eng || !Eng.getOwnTrades) return [];
  const activeId = Eng.activeBranchId || 'main';
  const own = Eng.getOwnTrades(activeId) || [];
  return own.filter(p => {
    const opened = Number.isFinite(p.openedAtBarTs) && p.openedAtBarTs > cutoffTs;
    const closed = Number.isFinite(p.closedAtBarTs) && p.closedAtBarTs > cutoffTs;
    return opened || closed;
  });
}

/** Show the fork-or-discard modal and act on the result. Returns
 *  true if the caller should proceed with the actual stepBack work,
 *  false if the user cancelled (cursor stays put).
 *
 *  - 'fork'    → create a new branch at `cutoffTs` (engine state is
 *                left intact, so the trades become the new branch's
 *                own history). Active branch is switched to it.
 *  - 'discard' → engine.rollbackToBarTs(cutoffTs) wipes the trades
 *                from the active branch.
 *  - cancel    → noop. */
async function _handleStepBackThroughTrades(cutoffTs, trades) {
  const Modals = window.BranchModals;
  const Engine = window.BranchEngine;
  if (!Modals || !Modals.forkOrDiscard || !Engine) {
    // Fallback: no modal infrastructure → just step back silently.
    return true;
  }

  // Pre-compute summary numbers for the modal stat block.
  let netPnL = 0;
  for (const p of trades) {
    if (Number.isFinite(p.realisedPnL))    netPnL += p.realisedPnL;
    if (Number.isFinite(p.commissionPaid)) netPnL -= p.commissionPaid;
  }
  const sign = netPnL >= 0 ? '+' : '−';
  const netPnLLabel = `${sign}$${Math.abs(netPnL).toFixed(2)}`;
  // Last trade by openedAtBarTs (most recent entry in the danger zone).
  const lastTrade = trades.slice().sort((a, b) =>
    (b.openedAtBarTs || 0) - (a.openedAtBarTs || 0))[0];
  const t_ = (k, vars) => (window.I18n && window.I18n.t) ? window.I18n.t(k, vars) : k;
  const lastTradeSummary = lastTrade
    ? `${lastTrade.side === 'long' ? t_('sim.posSideLong') : t_('sim.posSideShort')} ${lastTrade.qty} @ ${lastTrade.avgEntryPrice ? lastTrade.avgEntryPrice.toFixed(2) : '?'}`
    : '';

  const activeBranch = Engine.getBranch
    ? Engine.getBranch(Engine.activeBranchId)
    : null;
  // Spec §4.4 — auto-default "主線" → "Main"; user-renamed verbatim.
  const parentName = !activeBranch
    ? t_('branch.kindMain')
    : (activeBranch.kind === 'main' && (activeBranch.name === '主線' || activeBranch.name === 'Main')
        ? t_('branch.kindMain') : activeBranch.name);
  const tsLabel = t_('branch.barLabel', { n: '?' });
  const defaultName = `branch-${(Engine.getBranches ? Engine.getBranches().length : 1)}`;

  const result = await Modals.forkOrDiscard({
    parentName,
    forkBarLabel: tsLabel,
    forkBarTimestamp: cutoffTs,
    defaultName,
    tradeCount: trades.length,
    netPnLLabel,
    lastTradeSummary,
  });

  if (!result.confirmed) return false;
  if (result.action === 'fork') {
    // Create a new branch at the cutoff. Trades stay on their
    // original branch; the new branch starts empty (the user can
    // continue from cursor going forward).
    if (Engine.createBranch && Engine.setActiveBranch) {
      const branch = Engine.createBranch({
        name: result.name,
        kind: result.kind,
        parentId: Engine.activeBranchId,
        forkBarTimestamp: cutoffTs,
        note: result.note,
      });
      if (branch && branch.id) Engine.setActiveBranch(branch.id);
    }
    return true;
  }
  if (result.action === 'discard') {
    const eng = (window.SimController && window.SimController.engine) || null;
    if (eng && eng.rollbackToBarTs) {
      eng.rollbackToBarTs(cutoffTs);
      // Refresh the panel + canvas overlays so the wiped trades
      // disappear from the chart immediately.
      if (window.SimPanel    && window.SimPanel.refresh) window.SimPanel.refresh();
      if (window.SimOverlays && window.SimOverlays.sync) window.SimOverlays.sync();
    }
    return true;
  }
  return false;
}
/** Tick mode: where `,` lands — the start of the step unit (minute, or the
 *  display bar on seconds charts) holding the last played print; if the
 *  cursor already sits on a boundary, the one before it. */
function _tickStepBackTarget() {
  const unit = _tickStepMs();
  const last = Replay.subBars[Replay.cursorIdx - 1];
  const ref = (last && Replay.tickHistory.length) ? last.timestamp
    : (Number.isFinite(Replay.cursorTimestamp) ? Replay.cursorTimestamp - 1 : null);
  return ref == null ? null : Math.floor(ref / unit) * unit;
}

/** Undo one tickHistory entry (state only — caller redraws). */
function _popHistoryOne() {
  const h = Replay.tickHistory.pop();
  Replay.cursorIdx = h.cursorIdx;
  Replay.cursorTimestamp = h.cursorTimestamp;
  // _bumpMaxCursorTs is monotonic — backward jump is a no-op, but keep
  // the call here so every cursor mutation has the bump alongside it.
  _bumpMaxCursorTs();
  if (h.isNewBar) {
    // Undo "advance cursor": turn the just-placed bar back into a
    // placeholder and drop cursorBarIdx to its pre-advance value.
    const placeTs = Replay.displayBars[Replay.cursorBarIdx].timestamp;
    const fillPrice = Replay.placeholderFillPrice || 0;
    const phHigh = Number.isFinite(Replay.placeholderHigh) ? Replay.placeholderHigh : fillPrice;
    const phLow  = Number.isFinite(Replay.placeholderLow)  ? Replay.placeholderLow  : fillPrice;
    Replay.displayBars[Replay.cursorBarIdx] = {
      timestamp: placeTs,
      open: fillPrice, close: fillPrice,
      high: phHigh,    low: phLow,
      volume: 0, _placeholder: true,
    };
    Replay.cursorBarIdx = h.cursorBarIdx;
    Replay.displayBars.pop();
  } else {
    // Undo in-place aggregation: restore prior OHLC at cursorBarIdx.
    Replay.cursorBarIdx = h.cursorBarIdx;
    if (h.prevBar) {
      Replay.displayBars[Replay.cursorBarIdx] = { ...h.prevBar };
    }
  }
}

async function stepBack(byMinute) {
  if (!Replay.active) return;
  byMinute = byMinute === true;
  pause();

  // branching-replay-spec §3.1 (Phase 3) — if any trades exist on the
  // active branch with `executedAtBar > newCursorTs`, prompt the user
  // to fork or discard before stepping back. Suppress while a previous
  // prompt is still in flight (rapid `,` press).
  if (Replay._forkDiscardPending) return;
  // Predict the post-step cursor without mutating state. The new
  // cursor is whatever the most-recent tickHistory entry's
  // `cursorTimestamp` was, OR (slow path) cursor − subTfMs.
  const newCursorTs = _predictPostStepCursorTs(byMinute);
  if (Number.isFinite(newCursorTs)) {
    const trades = _tradesAfterCutoff(newCursorTs);
    if (trades.length > 0) {
      Replay._forkDiscardPending = true;
      try {
        const handled = await _handleStepBackThroughTrades(newCursorTs, trades);
        if (!handled) return;     // user cancelled — leave cursor where it was
      } finally {
        Replay._forkDiscardPending = false;
      }
    }
  }

  // Same scroll-preservation guard as tick() — this KLineChart build snaps
  // the view to the right edge on applyNewData, which makes every step jump
  // the chart forward.
  const _visBefore = Replay.chart.getVisibleRange && Replay.chart.getVisibleRange();
  const _cursorBefore = Replay.cursorBarIdx;

  // Tick mode: `,` rewinds to the previous step boundary (spec §5.4) —
  // pop every print at/after it from tickHistory; if the history runs out
  // first (trimmed, or a fresh pick), rebuild from that boundary instead.
  // `,` = one print back (pop one history entry); `<` (Shift+,) = to the
  // previous minute boundary. With no history left, `,` also falls back to
  // the boundary rebuild.
  const tickTarget = (_isTickMode() && (byMinute || !Replay.tickHistory.length)) ? _tickStepBackTarget() : null;
  const canPop = Replay.tickHistory.length && (tickTarget == null || (() => {
    const top = Replay.tickHistory[Replay.tickHistory.length - 1];
    const sub = Replay.subBars[top.cursorIdx];
    return sub && sub.timestamp >= tickTarget;
  })());
  if (canPop) {
    if (tickTarget == null) {
      _popHistoryOne();
    } else {
      const H = Replay.tickHistory;
      while (H.length) {
        const sub = Replay.subBars[H[H.length - 1].cursorIdx];
        if (!sub || sub.timestamp < tickTarget) break;
        _popHistoryOne();
      }
      // History ran out while a print at/after the target is still played
      // (history was trimmed): rebuild the display from the boundary.
      const stillPlayed = !H.length && Replay.subBars[Replay.cursorIdx - 1];
      if (stillPlayed && stillPlayed.timestamp >= tickTarget) {
        await setCursorAtTimestamp(tickTarget, { snapView: false });
        if (_visBefore && Replay.chart.getVisibleRange && Replay.chart.scrollToDataIndex) {
          _setViewRightAt(Replay.chart, _visBefore.to + (Replay.cursorBarIdx - _cursorBefore));
        }
        _refreshMini();
        _markReplayDirty();
        return;
      }
    }
    const active = Replay.displayBars[Replay.cursorBarIdx];
    Replay.inProgressBar = isPlaceholderBar(active) ? null : active;
    Replay.chart.applyNewData(Replay.displayBars, false);
    if (window.Drawing && window.Drawing.reanchorOverlaysWithDataIndex) {
      window.Drawing.reanchorOverlaysWithDataIndex(Replay.baseBars);
    }
    // Sim engine: re-render the panel & overlays. We don't replay the
    // tick into the engine (that would double-fill); we just refresh
    // the UI based on the now-restored bar state.
    if (window.SimPanel && window.SimPanel.refresh) window.SimPanel.refresh();
    if (window.SimOverlays && window.SimOverlays.sync) window.SimOverlays.sync();
    // Step-back: cursor stays at its current pixel position within the view,
    // so the view shifts by exactly the cursor delta (−1 for isNewBar undo,
    // 0 for in-place undo). One press = one visible unit of backward travel.
    if (_visBefore && Replay.chart.getVisibleRange && Replay.chart.scrollToDataIndex) {
      const cursorDelta = Replay.cursorBarIdx - _cursorBefore;
      const targetTo = _visBefore.to + cursorDelta;
      const _visAfter = Replay.chart.getVisibleRange();
      if (_visAfter && (_visAfter.from !== _visBefore.from || cursorDelta !== 0)) {
        _setViewRightAt(Replay.chart, targetTo);
      }
    }
    updateStatus();
    return;
  }

  // Rewind past pick: cursor moves back by one sub-TF step
  if (Replay.cursorTimestamp == null || !Replay.baseBars.length) return;
  const newTs = tickTarget != null ? tickTarget : Replay.cursorTimestamp - Replay.subTfMs;
  if (newTs < Replay.baseBars[0].timestamp) return;
  await setCursorAtTimestamp(newTs, { snapView: false });
  // Cursor-delta-based view shift — same behavior as fast-path so the user's
  // pan/zoom position survives rapid stepBack presses.
  if (_visBefore && Replay.chart.getVisibleRange && Replay.chart.scrollToDataIndex) {
    const cursorDelta = Replay.cursorBarIdx - _cursorBefore;
    const targetTo = _visBefore.to + cursorDelta;
    _setViewRightAt(Replay.chart, targetTo);
  }
  _refreshMini();
  _markReplayDirty();
}

// Generic cursor setter — used by the rewind-past-pick path.
// Uses a request counter to cancel stale work: when the user presses `,`
// repeatedly, in-flight buildPartialBar/fetchSubBars calls from earlier
// presses can resolve AFTER later ones started, and racing pushes to
// displayBars would stack partial bars on top of each other. Checking
// reqId after every await makes only the latest call commit state.
let _cursorReqCounter = 0;

async function setCursorAtTimestamp(ts, opts = {}) {
  const { snapView = true } = opts;
  // Tick mode: the partial bar is rebuilt from 1-min bars, which can only
  // stop on a whole minute — a mid-minute cursor would show that whole
  // minute AND replay its remaining prints again. Start at the boundary.
  if (_isTickMode() && Number.isFinite(ts)) ts = Math.floor(ts / _tickStepMs()) * _tickStepMs();
  const reqId = ++_cursorReqCounter;

  // Load a bounded history window around ts when it's a DEEP-history jump:
  //   (a) ts is outside the loaded bars (resume can't otherwise place it), or
  //   (b) ts sits so far back that the forward tail to the present is huge —
  //       which happens when currentBars was scrolled back to span the target.
  //       Without this the placeholder zone stretches all the way to now (a
  //       giant empty gap + a scary "remaining" count) and the chart lags.
  // Normal step-back near the cursor keeps its already-bounded window untouched.
  const bb = Replay.baseBars;
  if (bb.length) {
    let needWindow = ts < bb[0].timestamp || ts > bb[bb.length - 1].timestamp;
    if (!needWindow) {
      // binary-search the last bar <= ts, then measure the forward tail
      let lo = 0, hi = bb.length - 1, at = 0;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (bb[mid].timestamp <= ts) { at = mid; lo = mid + 1; } else hi = mid - 1; }
      if (bb.length - at > MAX_FORWARD_TAIL) needWindow = true;
    }
    if (needWindow) {
      await _loadHistoryWindowAround(ts);
      if (reqId !== _cursorReqCounter) return;
    }
  }

  const dispStart = findDisplayBarStart(ts);
  if (dispStart == null) return;
  let idx = -1;
  for (let i = 0; i < Replay.baseBars.length; i++) {
    if (Replay.baseBars[i].timestamp === dispStart) { idx = i; break; }
  }
  if (idx < 0) return;

  // Compute partial BEFORE mutating state so we can abandon if stale
  let partial = null;
  if (dispStart !== ts) {
    partial = await buildPartialBar(dispStart, ts);
    if (reqId !== _cursorReqCounter) return;  // a newer stepBack has started
  }

  // Commit state (synchronous section — safe from race)
  Replay.cursorTimestamp = ts;
  _bumpMaxCursorTs();
  Replay.tickHistory = [];
  Replay.cursorBarIdx = idx;
  const prevReal2 = Replay.baseBars[idx - 1] || Replay.baseBars[idx];
  Replay.placeholderFillPrice = (prevReal2 && Number.isFinite(prevReal2.close))
    ? prevReal2.close : 0;
  // Recompute placeholder Y-range hint + ensure wick-hide style is applied
  // on the restore-from-save path (which doesn't go through setCursorAtBarIdx).
  _computePlaceholderRange(idx);
  _hidePlaceholderWicks();
  const past = Replay.baseBars.slice(0, idx);
  // Cursor slot + placeholders for every remaining baseBar + LOOKAHEAD past
  // the end (see setCursorAtBarIdx for why we cover the full baseBars range).
  const slots = makeFutureSlots(idx,
    Math.max(1, Replay.baseBars.length - idx) + LOOKAHEAD_BARS);
  if (partial) slots[0] = partial;                  // replace cursor-slot placeholder
  Replay.displayBars = past.concat(slots);
  Replay.inProgressBar = partial || null;
  Replay.chart.applyNewData(Replay.displayBars, true);
  try { Replay.chart.setOffsetRightDistance(40); } catch (e) {}
  // Position cursor 5 placeholders from the right edge — matches the
  // setCursorAtBarIdx pick flow. Callers doing small cursor adjustments
  // (stepBack slow-path) pass {snapView:false} and handle their own scroll
  // so the user's panned/zoomed view doesn't keep getting reset.
  if (snapView) {
    try {
      if (Replay.chart.scrollToDataIndex) {
        _setViewRightAt(Replay.chart, idx + 5);
      }
    } catch (e) { /* ignore */ }
  }
  if (window.Drawing && window.Drawing.reanchorOverlaysWithDataIndex) {
    window.Drawing.reanchorOverlaysWithDataIndex(Replay.baseBars);
  }

  // Mark subBars stale — actual fetch is deferred until user presses play or
  // `.` (see ensureSubBarsReady). This keeps rapid stepBack presses purely
  // local (cached partial + chart.applyNewData).
  Replay._subBarsStale = true;
  Replay.cursorIdx = 0;
  // Refresh sim overlays — cursor jumped, trades that were visible may
  // now be "in the future" per branching-replay-spec §2.1's replay
  // cursor filter. _syncTradeArrows reads Replay.cursorTimestamp on
  // each call so simply triggering a sync is enough.
  if (window.SimOverlays && window.SimOverlays.sync) window.SimOverlays.sync();
  if (window.SimPanel && window.SimPanel.refresh) window.SimPanel.refresh();
  updateStatus();
  _refreshMini();
  _markReplayDirty();
}

// View-only scroll to the current replay cursor (the latest replayed bar) — the
// "最新K棒" action. Does NOT move the cursor / touch the record, so it does not
// count as replay progress (contrast setCursorAtTimestamp which rewinds + clears
// tickHistory + bumps maxCursorTs). Returns you to "now" after an object-tree
// navigation jump without wiping the replay record.
Replay.scrollViewToCursor = function () {
  if (!Replay.active || !Replay.chart || !Replay.chart.scrollToDataIndex) return;
  const idx = Number.isFinite(Replay.cursorBarIdx) ? Replay.cursorBarIdx : 0;
  try { Replay.chart.scrollToDataIndex(idx + 5, 0); } catch (e) {}
};

// Exposed exit — used by the object-tree jump when the target is a bar the replay
// hasn't reached yet (its bars are placeholders): exit replay, then the caller
// loads a bounded window around it (App.browseToTimestamp).
Replay.exit = function () { return exitReplay(); };

// Call before any forward-tick operation (play / .). If the cached subBars
// don't start at the current cursor, re-fetch them. Rapid successive calls
// SHARE the same in-flight promise (dedup) — without this, rapid `.` presses
// would fire N parallel HTTP requests that race and overwrite each other.
let _subBarsFetchPromise = null;

async function ensureSubBarsReady() {
  // Ready when: not flagged stale AND we still have unplayed sub-bars ahead
  // of cursorIdx. (cursorTimestamp advances on every tick; comparing it to
  // subBars[0].timestamp would always refetch after the first tick.)
  if (!Replay._subBarsStale
      && Replay.subBars.length
      && Replay.cursorIdx < Replay.subBars.length) {
    return;
  }
  // Tick mode, current chunk played out but the stream goes on: append the
  // next chunk instead of refetching from the cursor (keeps step-back history).
  if (!Replay._subBarsStale && Replay.subBars.length && _streamHasMore()) {
    await _maybePrefetch(true);
    return;
  }
  if (_subBarsFetchPromise) {
    await _subBarsFetchPromise;
    return;
  }
  const cursorAtStart = Replay.cursorTimestamp;
  _subBarsFetchPromise = (async () => {
    const endMs = Replay.baseBars[Replay.baseBars.length - 1].timestamp + Replay.displayTfMs;
    try {
      const res = await _loadSubBars(cursorAtStart, endMs);
      // If cursor moved during the fetch, this result is stale — discard.
      if (cursorAtStart === Replay.cursorTimestamp) {
        _commitSubBars(res);
        Replay._subBarsStale = false;
      }
    } catch (e) {
      console.error(e);
      if (cursorAtStart === Replay.cursorTimestamp) _commitSubBars(null);
    } finally {
      _subBarsFetchPromise = null;
    }
  })();
  await _subBarsFetchPromise;
}

// Re-fetch sub-bars using current cursorTimestamp + subTf. Does NOT mutate
// cursorTimestamp, displayBars, or inProgressBar — call after changing subTf.
async function refreshSubBars() {
  if (!Replay.cursorTimestamp || !Replay.baseBars.length) return;
  const startMs = Replay.cursorTimestamp;
  const endMs = Replay.baseBars[Replay.baseBars.length - 1].timestamp + Replay.displayTfMs;
  try {
    _commitSubBars(await _loadSubBars(startMs, endMs));
  } catch (e) {
    console.error(e);
    _commitSubBars(null);
  }
  updateStatus();
}

// Cache: 1-min bars covering one display-TF bin. Fetched once per bin so
// that rapid stepBack within the same bin (e.g. 1m sub inside a 15m bar)
// rebuilds the partial bar synchronously — no HTTP round-trip per press.
const _partialCache = { binStart: null, mins: [] };

// Build a partial display-TF bar by aggregating 1-min data from `binStart`
// (the display-TF bar's start timestamp) up to but NOT including `cursorTs`.
// Returned bar has timestamp=binStart so subsequent ticks will aggregate
// into it (their findDisplayBarStart maps to the same binStart).
async function buildPartialBar(binStart, cursorTs) {
  if (_partialCache.binStart !== binStart) {
    const binEnd = binStart + Replay.displayTfMs;
    try {
      _partialCache.mins = await fetchSubBars('1', binStart, binEnd - 1);
      _partialCache.binStart = binStart;
    } catch (e) {
      console.error('[buildPartialBar]', e);
      _partialCache.binStart = null;
      _partialCache.mins = [];
      return null;
    }
  }
  const bars = _partialCache.mins.filter(b =>
    b.timestamp >= binStart && b.timestamp < cursorTs);
  if (!bars.length) return null;
  let high = bars[0].high, low = bars[0].low, volume = 0;
  for (const b of bars) {
    if (b.high > high) high = b.high;
    if (b.low  < low)  low  = b.low;
    volume += b.volume;
  }
  return {
    timestamp: binStart,
    open:   bars[0].open,
    high, low,
    close:  bars[bars.length - 1].close,
    volume,
  };
}

function jumpToEnd() {
  if (_isTickMode()) { _runTicks(() => true, Infinity); return; }
  while (Replay.cursorIdx < Replay.subBars.length) tick();
}

/** Tick mode step forward. `.` plays ONE print; `>` (Shift+.) plays every
 *  print up to the next step boundary (one minute, or one display bar on
 *  seconds charts), redrawing once. Waits for the next stream chunk when
 *  the current one runs out mid-step. */
let _tickStepBusy = false;
async function _stepForwardTick(byMinute) {
  if (_tickStepBusy) return;
  _tickStepBusy = true;
  try {
    await ensureSubBarsReady();
    if (!byMinute) {
      // `.` = one trade print: the bar grows tick by tick.
      if (Replay.cursorIdx >= Replay.subBars.length && _streamHasMore()) await _maybePrefetch(true);
      if (Replay.active && _isTickMode()) _runTicks(() => true, 1);
      return;
    }
    const first = Replay.subBars[Replay.cursorIdx];
    if (!first) return;
    const unit = _tickStepMs();
    const boundary = Math.floor(first.timestamp / unit) * unit + unit;
    for (;;) {
      _runTicks(sub => sub.timestamp < boundary, Infinity);
      if (Replay.cursorIdx < Replay.subBars.length || !_streamHasMore()) break;
      await _maybePrefetch(true);
      if (!Replay.active || !_isTickMode()) break;
    }
  } finally {
    _tickStepBusy = false;
  }
}

/** Tick-mode play frame: advance the simulated market clock by real elapsed
 *  time × speed (speed N = N× real time: 1 real second = N market seconds,
 *  so 60x ≈ one 1-min bar per second) and play every
 *  item up to it (spec §6). */
function _tickClockFrame() {
  if (!Replay.playing || !Replay.active) return;
  const now = performance.now();
  const dt = Math.min(250, now - (Replay._clockLast || now));
  Replay._clockLast = now;
  Replay._simNow += dt * Replay.speed;          // speed N = N× real time (1 real s = N market s)
  if (Replay.cursorIdx >= Replay.subBars.length) {
    if (_streamHasMore()) {
      // Starved: hold the clock at the last print until the chunk lands.
      _maybePrefetch(true);
      Replay._simNow = Replay._lastPlayedTs ?? Replay._simNow;
      updateStatus();
      return;
    }
    pause();
    return;
  }
  const next = Replay.subBars[Replay.cursorIdx];
  // Session breaks / weekends: jump the clock instead of waiting them out.
  if (next.timestamp > Replay._simNow
      && (Replay._lastPlayedTs == null || next.timestamp - Replay._lastPlayedTs > TICK_GAP_SKIP_MS)) {
    Replay._simNow = next.timestamp;
  }
  const limit = Replay._simNow;
  const n = _runTicks(sub => sub.timestamp <= limit, MAX_TICKS_PER_FRAME);
  if (n) {
    Replay._lastPlayedTs = Replay.subBars[Replay.cursorIdx - 1].timestamp;
    // Fast tape: let the clock lag instead of stalling the UI.
    if (n >= MAX_TICKS_PER_FRAME) Replay._simNow = Replay._lastPlayedTs;
  }
}

// ---- Bar-close countdown (tick mode) ------------------------------------
// MultiCharts-style "time left in this bar" tag under the last-price label
// on the price axis. Market "now" = the play clock while playing, else the
// last played print (or the cursor when no print of this bar is played).
let _cdTimer = null;
function _fmtCountdown(ms, cs) {
  // cs = show hundredths (逐筆): "mm:ss.cc" so single prints are easy to check.
  ms = Math.max(0, ms);
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), ss = s % 60;
  const p2 = n => String(n).padStart(2, '0');
  const tail = cs ? '.' + p2(Math.floor((ms % 1000) / 10)) : '';
  return (h ? `${h}:${p2(m)}:${p2(ss)}` : `${p2(m)}:${p2(ss)}`) + tail;
}
// One tag per chart host (main #chart + every multi-TF pane), keyed by the
// host element. Each host tracks its own mouse Y: the crosshair's price
// label is drawn on the canvas UNDER the HTML tag, so the tag steps aside
// while the crosshair label would overlap it (last-price label may stay under).
const _cdTags = new Map();   // host -> { el, mouseY }
function _cdTagFor(host) {
  let t = _cdTags.get(host);
  if (t && t.el.isConnected) return t;
  const el = document.createElement('div');
  el.className = 'rep-bar-countdown';
  if (host.id === 'chart') el.id = 'rep-bar-countdown';
  el.style.cssText = 'position:absolute;z-index:5;pointer-events:none;color:#fff;'
    + 'font:11px "Helvetica Neue",Arial,sans-serif;padding:1px 4px;border-radius:2px;white-space:nowrap;';
  host.appendChild(el);
  t = { el, mouseY: null };
  if (!host._cdWired) {
    host._cdWired = true;
    host.addEventListener('mousemove', (e) => {
      const tg = _cdTags.get(host);
      if (tg) tg.mouseY = e.clientY - host.getBoundingClientRect().top;
    });
    host.addEventListener('mouseleave', () => { const tg = _cdTags.get(host); if (tg) tg.mouseY = null; });
  }
  _cdTags.set(host, t);
  return t;
}
/** Place/refresh one host's tag for `bar` (tfMs long) at market time `now`;
 *  returns false (caller hides) when it can't be shown. */
function _drawCountdownTag(host, chart, bar, tfMs, now, cs) {
  if (!host || !chart || !bar || isPlaceholderBar(bar) || !Number.isFinite(tfMs)) return false;
  const end = bar.timestamp + tfMs;
  if (!Number.isFinite(now) || now >= end) return false;     // bar already closed (pane not built live)
  if (now < bar.timestamp) now = bar.timestamp;
  let y, ax;
  try {
    y = chart.convertToPixel({ value: bar.close }, { paneId: 'candle_pane' }).y;
    ax = chart.getSize('candle_pane', 'yAxis');
  } catch (e) { return false; }
  if (!ax || !Number.isFinite(y) || y < 0 || y > ax.height) return false;
  const t = _cdTagFor(host);
  const st = chart.getStyles().candle.priceMark.last;
  t.el.style.background = bar.close > bar.open ? st.upColor : bar.close < bar.open ? st.downColor : st.noChangeColor;
  t.el.textContent = _fmtCountdown(end - now, cs);
  const top = ax.top + y + 11;
  t.el.style.left = (ax.left + 1) + 'px';
  t.el.style.top = top + 'px';
  // Crosshair price label (~20px, centred on the mouse) over the tag → hide.
  const hit = t.mouseY != null && t.mouseY > top - 12 && t.mouseY < top + 28;
  t.el.style.display = hit ? 'none' : '';
  return true;
}
function _updateBarCountdown() {
  const shown = new Set();
  if (Replay.active && Replay.chart) {
    const tick = _isTickMode();
    // Market "now": tick mode = play clock while playing, else the last
    // played print; bar sub-TF = cursorTimestamp (start of the next
    // unplayed sub-bar = how far the market has run).
    let now;
    if (tick) {
      const last = Replay.subBars[Replay.cursorIdx - 1];
      now = last ? last.timestamp : Replay.cursorTimestamp;
      if (Replay.playing && Number.isFinite(Replay._simNow)) now = Math.max(now, Replay._simNow);
    } else {
      now = Replay.cursorTimestamp;
    }
    // Step granularity: a chart gets a countdown only when its bar is built
    // from FINER updates (逐筆 → any minute TF; e.g. 1m steps → 5m chart).
    const stepMs = tick ? 1000 : Replay.subTfMs;
    const finer = tfMs => Number.isFinite(tfMs) && Number.isFinite(stepMs) && tfMs > stepMs;
    const main = document.getElementById('chart');
    if (main && finer(Replay.displayTfMs)
        && _drawCountdownTag(main, Replay.chart, Replay.displayBars[Replay.cursorBarIdx], Replay.displayTfMs, now, tick)) {
      shown.add(main);
    }
    const PM = window.PaneManager;
    for (const p of (PM && PM.panes) || []) {
      const bars = p._replayDisplayBars;
      const host = p.containerId && document.getElementById(p.containerId);
      const tfMs = parseTfMs(p.tf);
      if (host && p.chart && bars && bars.length && finer(tfMs)
          && _drawCountdownTag(host, p.chart, bars[bars.length - 1], tfMs, now, tick)) {
        shown.add(host);
      }
    }
  }
  for (const [host, t] of _cdTags) {
    if (!host.isConnected) { _cdTags.delete(host); continue; }
    if (!shown.has(host)) t.el.style.display = 'none';
  }
}
function _startBarCountdown() {
  if (_cdTimer) return;
  _cdTimer = setInterval(_updateBarCountdown, 100);
}

// Dragging during play is allowed: the per-tick redraw is in place (no
// view reset) and _afterAdvance only follows the cursor while it is on
// screen near the right edge and no drag is in progress. To get back to
// live following, drag/scroll the cursor back into view (or 最新K棒).
let _userDragging = false;
function _wireDragTracking() {
  const host = document.getElementById('chart');
  if (!host || host._replayDragWired) return;
  host._replayDragWired = true;
  host.addEventListener('mousedown', (e) => { if (e.button === 0) _userDragging = true; });
  window.addEventListener('mouseup', () => { _userDragging = false; });
  host.addEventListener('touchstart', () => { _userDragging = true; }, { passive: true });
  window.addEventListener('touchend', () => { _userDragging = false; });
}
function _setChartInteractionLocked(locked) {
  // Kept as a hook (play/pause call it) — pan is no longer locked.
  _wireDragTracking();
  const chart = Replay.chart;
  try { if (chart && typeof chart.setScrollEnabled === 'function') chart.setScrollEnabled(true); } catch (e) { /* ignore */ }
}

// ---- Play / pause ----
async function play() {
  if (!Replay.active || Replay.playing) return;
  await ensureSubBarsReady();
  if (!Replay.active) return;                 // user may have exited while we awaited
  Replay.playing = true;
  _setChartInteractionLocked(true);
  if (_isTickMode()) {
    const prev = Replay.subBars[Replay.cursorIdx - 1];
    Replay._lastPlayedTs = prev ? prev.timestamp : null;
    Replay._simNow = Number.isFinite(Replay.cursorTimestamp) ? Replay.cursorTimestamp
      : (Replay.subBars[Replay.cursorIdx] || {}).timestamp;
    Replay._clockLast = performance.now();
    Replay.intervalHandle = setInterval(_tickClockFrame, TICK_FRAME_MS);
    updatePlayIcon();
    return;
  }
  Replay.intervalHandle = setInterval(_tickBatch, tickIntervalMs());
  updatePlayIcon();
}

function pause() {
  Replay.playing = false;
  _setChartInteractionLocked(false);
  if (Replay.intervalHandle) {
    clearInterval(Replay.intervalHandle);
    Replay.intervalHandle = null;
  }
  updatePlayIcon();
}

function togglePlay() {
  if (Replay.playing) pause();
  else play();
}

function updatePlayIcon() {
  const icon = document.getElementById('rep-play-icon');
  if (Replay.playing) {
    icon.innerHTML = '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>';
  } else {
    icon.innerHTML = '<polygon points="5 3 19 12 5 21 5 3"/>';
  }
}

function updateStatus() {
  const el = document.getElementById('rep-status');
  if (!el) return;
  if (!Replay.active) { el.textContent = ''; return; }
  const remaining = Replay.subBars.length - Replay.cursorIdx;
  el.classList.remove('rep-status-fallback');
  if (_isTickMode() && Number.isFinite(Replay.cursorTimestamp)) {
    // 逐筆: say which feed is driving right now (spec §5.3) instead of a
    // remaining count (the stream is loaded in chunks).
    const t_ = (k) => (window.I18n && window.I18n.t) ? window.I18n.t(k) : k;
    const starving = remaining <= 0 && _streamHasMore();
    const src = _feedSrcAt(Replay.cursorTimestamp)
      || _feedSrcAt((Replay.subBars[Replay.cursorIdx - 1] || {}).timestamp);
    const label = starving ? t_('replay.srcLoading')
      : src === '1m' ? t_('replay.srcFallback') : t_('replay.srcTick');
    // Last played print, in the chart's own clock (ET = the exchange wall
    // clock shifted by the bar-end label convention, same as the time axis).
    const last = Replay.subBars[Replay.cursorIdx - 1];
    let tStr = '';
    if (last) {
      try {
        tStr = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York',
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
          .format(new Date(last.timestamp));
      } catch (e) { tStr = new Date(last.timestamp).toISOString().slice(0, 19); }
    }
    el.textContent = tStr ? `${tStr}  ·  ${label}` : label;
    if (src === '1m') el.classList.add('rep-status-fallback');
    if (window.PaneManager && window.PaneManager.onReplayStatusUpdate) {
      window.PaneManager.onReplayStatusUpdate();
    }
    return;
  }
  // Status format not in spec §3.3 master dictionary — translate inline.
  // zh: "T · 剩 N subTf"  /  en: "T · N subTf left"
  const lang = (window.I18n && window.I18n.lang) || 'zh';
  if (Replay.inProgressBar) {
    const t = new Date(Replay.inProgressBar.timestamp);
    const tStr = t.toISOString().replace('T', ' ').slice(0, 16);
    el.textContent = lang === 'en'
      ? `${tStr}  ·  ${remaining} ${Replay.subTf} left`
      : `${tStr}  ·  剩 ${remaining} ${Replay.subTf}`;
  } else {
    el.textContent = lang === 'en'
      ? `Ready  ·  ${remaining} ${Replay.subTf} pending`
      : `準備就緒  ·  ${remaining} ${Replay.subTf} 待播`;
  }
  // updateStatus() is called from every cursor-mutating path in this file
  // (tick, stepBack, TF-switch mid-replay, cursor re-pick, enter/exit) —
  // the one safe, uniform hook for pane_manager.js's multi-TF panes to
  // resync with the replay cursor, rather than trying to intercept each
  // mutation path individually. Fire-and-forget: PaneManager's own async
  // fetches are internally re-entrancy-guarded per pane.
  if (window.PaneManager && window.PaneManager.onReplayStatusUpdate) {
    window.PaneManager.onReplayStatusUpdate();
  }
}

// ---- Pick mode (click chart to set cursor) ----
// Visual feedback (TradingView-style): scissor cursor + the chart's native
// crosshair restyled to a solid blue vertical line (so we still get its time
// tooltip on the x-axis) + a dim overlay covering bars to the right.
let _pickDim = null;
let _pickDimMini = null;          // mirror dim inside #mini-chart so the
                                  // sub-chart also visually hides bars
                                  // past the picked cursor.
let _pickMouseMoveHandler = null;
let _pickContextHandler = null;
let _savedCrosshairStyles = null;

function _ensurePickOverlays() {
  const area = document.getElementById('chart-area');
  if (!area) return null;
  if (!_pickDim) {
    // Hosted in #chart (the main chart's own box), not #chart-area: with
    // multi-TF panes open #chart-area also holds the layout bar and the
    // panes, so an area-relative dim sat in the wrong place and was simply
    // hidden in multi-pane mode — picking a bar showed no highlight at all
    // ("選擇K線 doesn't come up"). #chart-relative works in both modes.
    _pickDim = document.createElement('div');
    _pickDim.className = 'pick-dim';
    (document.getElementById('chart') || area).appendChild(_pickDim);
  }
  // If the mini chart is open, mirror the dim onto it. Mini-side dim
  // has its own per-chart pixel computation in `_updatePickOverlay`
  // (mini's yAxis width / offsetRight may differ from main's, so we
  // can't just reuse the main snappedX directly).
  for (const pane of _pickPanes()) {
    if (_pickPaneDims.has(pane.id)) continue;
    const body = document.getElementById(pane.containerId);
    if (!body) continue;
    const dim = document.createElement('div');
    dim.className = 'pick-dim pick-dim-pane';
    dim.style.display = 'none';
    body.appendChild(dim);
    _pickPaneDims.set(pane.id, dim);
  }
  const miniBody = document.getElementById('mini-chart');
  const miniPanel = document.getElementById('mini-chart-panel');
  if (miniBody && miniPanel && !miniPanel.hidden && !_pickDimMini) {
    _pickDimMini = document.createElement('div');
    _pickDimMini.className = 'pick-dim';
    miniBody.appendChild(_pickDimMini);
  }
  return area;
}


// ---- 選擇K線 across multi-TF panes ----
// While picking, every open pane shows the same pick line + dim as the main
// chart, all on the SAME moment, and a pane can be clicked to pick too. The
// cursor itself is always a main-chart bar: a pane pick sets it to the main
// bar containing the clicked pane bar's open time (a 15m bar at 10:15 →
// replay from 10:15).
const _pickPaneDims = new Map();   // paneId → dim element (inside the pane's chart box)
let _pickPaneClicks = [];          // [element, handler] capture listeners to undo
function _pickPanes() {
  const PM = window.PaneManager;
  return (PM && PM.active && Array.isArray(PM.panes)) ? PM.panes.filter((p) => p.chart && p.containerId) : [];
}
/** Largest index whose bar opens at or before ts (-1 if none). */
function _pickFloorIdx(bars, ts) {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].timestamp <= ts) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
/** Open time of the bar under x on `chart` (null if none). */
function _pickTsAtX(chart, x) {
  try {
    const out = chart.convertFromPixel({ x, y: 0 }, { paneId: 'candle_pane' });
    const pt = Array.isArray(out) ? out[0] : out;
    const d = chart.getDataList();
    if (!pt || !Number.isFinite(pt.dataIndex) || !d.length) return null;
    const i = Math.max(0, Math.min(d.length - 1, pt.dataIndex));
    return d[i].timestamp;
  } catch (e) { return null; }
}
/** x of the bar (on `chart`) that contains ts; null if before its data. */
function _pickXForTs(chart, ts) {
  try {
    const d = chart.getDataList();
    const i = _pickFloorIdx(d, ts);
    if (i < 0) return null;
    const out = chart.convertToPixel({ dataIndex: i, value: 0 }, { paneId: 'candle_pane' });
    const px = Array.isArray(out) ? out[0] : out;
    return px && Number.isFinite(px.x) ? px.x : null;
  } catch (e) { return null; }
}
function _placePickDim(dim, x, width) {
  if (!dim) return;
  if (x == null || x < 0 || x > width) { dim.style.display = 'none'; return; }
  dim.style.display = 'block';
  dim.style.left = (x + 2) + 'px';
  dim.style.width = Math.max(0, width - x - 2) + 'px';
}
/** Put every pane's pick line on the bar containing `ts` (never past a
 *  pane's last bar — in replay that is the cursor already). */
function _syncPanePickDims(ts) {
  for (const pane of _pickPanes()) {
    const dim = _pickPaneDims.get(pane.id);
    const body = document.getElementById(pane.containerId);
    if (!dim || !body) continue;
    let x = Number.isFinite(ts) ? _pickXForTs(pane.chart, ts) : null;
    const d = pane.chart.getDataList();
    if (x != null && d.length) {
      const lastX = _pickXForTs(pane.chart, d[d.length - 1].timestamp);
      if (lastX != null && x > lastX) x = lastX;
    }
    _placePickDim(dim, x, body.getBoundingClientRect().width);
  }
}

function _removePickOverlays() {
  if (_pickDim) { _pickDim.remove(); _pickDim = null; }
  if (_pickDimMini) { _pickDimMini.remove(); _pickDimMini = null; }
  for (const el of _pickPaneDims.values()) el.remove();
  _pickPaneDims.clear();
  for (const [el, fn] of _pickPaneClicks) el.removeEventListener('click', fn, true);
  _pickPaneClicks = [];
  if (_pickMouseMoveHandler) {
    document.removeEventListener('mousemove', _pickMouseMoveHandler);
    _pickMouseMoveHandler = null;
  }
  if (_pickContextHandler) {
    const area = document.getElementById('chart-area');
    if (area) area.removeEventListener('contextmenu', _pickContextHandler, true);
    _pickContextHandler = null;
  }
  document.body.classList.remove('replay-picking');
}

// Align the pick line to KLineChart's bar-snapped crosshair position so
// they don't drift apart as the mouse moves between bars.
let _crosshairSubscribed = false;

// Apply/restore crosshair styling so the vertical line is a solid blue ruler
// while picking, but horizontal + tooltip stay hidden to declutter.
function _applyPickCrosshair() {
  try {
    // Snapshot current crosshair styles so we can restore them on exit.
    if (Replay.chart.getStyles) {
      const s = Replay.chart.getStyles();
      if (s && s.crosshair) _savedCrosshairStyles = JSON.parse(JSON.stringify(s.crosshair));
    }
    Replay.chart.setStyles({
      crosshair: {
        show: true,
        vertical: {
          line: { color: '#2962ff', style: 'solid', size: 2 },
        },
        // Hide the horizontal crosshair line while picking — the user only
        // needs the vertical ruler + date label.
        horizontal: { show: false },
      },
    });
  } catch (e) { /* ignore */ }
}

function _restorePickCrosshair() {
  try {
    if (_savedCrosshairStyles) {
      Replay.chart.setStyles({ crosshair: _savedCrosshairStyles });
    } else {
      // Fallback default.
      Replay.chart.setStyles({
        crosshair: {
          show: true,
          vertical: { line: { color: '#888', style: 'dashed', size: 1 } },
          horizontal: { show: true, line: { color: '#888', style: 'dashed', size: 1 } },
        },
      });
    }
  } catch (e) { /* ignore */ }
  _savedCrosshairStyles = null;
}

// If replay already has a cursor, re-picking can only go BACKWARD — return
// the pixel X of the current cursor bar so the pick line can be clamped.
function _pickMaxX() {
  if (!Replay.chart || !Number.isFinite(Replay.cursorBarIdx)) return null;
  if (Replay.cursorBarIdx <= 0) return null;    // no cursor yet — no clamp
  try {
    const bar = Replay.displayBars[Replay.cursorBarIdx];
    if (!bar) return null;
    const px = Replay.chart.convertToPixel(
      [{ dataIndex: Replay.cursorBarIdx, value: bar.close }],
      { paneId: 'candle_pane' });
    if (Array.isArray(px) && px[0] && Number.isFinite(px[0].x)) return px[0].x;
  } catch (e) {}
  return null;
}

function _updatePickOverlay(snappedX) {
  if (!_pickDim) return;
  const host = _pickDim.parentElement;
  if (!host) return;
  const rect = host.getBoundingClientRect();
  // Clamp to [0, maxX] so user can't pick past the current replay cursor.
  const maxX = _pickMaxX();
  if (snappedX == null) snappedX = 0;
  if (maxX != null && snappedX > maxX) snappedX = maxX;
  if (snappedX < 0 || snappedX > rect.width) {
    _pickDim.style.display = 'none';
    if (_pickDimMini) _pickDimMini.style.display = 'none';
    return;
  }
  _pickDim.style.display = 'block';
  _pickDim.style.left  = (snappedX + 2) + 'px';
  _pickDim.style.width = Math.max(0, rect.width - snappedX - 2) + 'px';

  _updateMiniPickDim(snappedX);
  if (_pickPaneDims.size && Replay.chart) _syncPanePickDims(_pickTsAtX(Replay.chart, snappedX));
}

/** Mirror the pick-dim onto the mini chart. Main + mini are
 *  viewport-sync'd (same barSpace + same right-edge dataIndex +
 *  same offsetRight), and chart-area / mini-chart share the same
 *  X origin (both flex children of #main with no left padding), so
 *  the same bar sits at the same X on both — we can reuse the
 *  main-side snappedX directly. Lazy-creates _pickDimMini if the
 *  user opens the mini AFTER pick mode started. */
function _updateMiniPickDim(snappedX) {
  const Mini = window.MiniChart;
  const miniBody = document.getElementById('mini-chart');
  const miniPanel = document.getElementById('mini-chart-panel');
  const miniOpen = !!(Mini && Mini.chart && miniPanel && !miniPanel.hidden && miniBody);
  if (!miniOpen) {
    if (_pickDimMini) { _pickDimMini.remove(); _pickDimMini = null; }
    return;
  }
  if (!_pickDimMini) {
    _pickDimMini = document.createElement('div');
    _pickDimMini.className = 'pick-dim';
    miniBody.appendChild(_pickDimMini);
  }
  const miniRect = miniBody.getBoundingClientRect();
  if (snappedX < 0 || snappedX > miniRect.width) {
    _pickDimMini.style.display = 'none';
    return;
  }
  _pickDimMini.style.display = 'block';
  _pickDimMini.style.left  = (snappedX + 2) + 'px';
  _pickDimMini.style.width = Math.max(0, miniRect.width - snappedX - 2) + 'px';
}

function _cancelPick() {
  if (!Replay.picking) return;
  Replay.picking = false;
  _removePickOverlays();
  _restorePickCrosshair();
  document.getElementById('rep-pick-main').classList.remove('active');
  const s = document.getElementById('rep-status');
  if (s) s.textContent = '';
}

function enterPickMode() {
  if (!Replay.active) return;
  // Second click cancels.
  if (Replay.picking) { _cancelPick(); return; }
  Replay.picking = true;
  document.body.classList.add('replay-picking');
  document.getElementById('rep-pick-main').classList.add('active');
  const status = document.getElementById('rep-status');
  if (status) status.textContent = (window.I18n && window.I18n.t)
    ? window.I18n.t('replay.statusPickClick')
    : '請點擊圖表設定起點（左鍵確定｜右鍵取消）';

  // Restyle the native crosshair: solid blue vertical ruler (keeps the
  // x-axis date/time tooltip intact); horizontal line hidden.
  _applyPickCrosshair();

  const area = _ensurePickOverlays();
  if (!area) return;

  // Primary: use KLineChart's own crosshair x (bar-snapped) so the pick line
  // tracks EXACTLY with the dashed crosshair, no horizontal drift.
  if (!_crosshairSubscribed && Replay.chart && Replay.chart.subscribeAction) {
    try {
      Replay.chart.subscribeAction('onCrosshairChange', (data) => {
        if (!Replay.picking) return;
        // data.x is relative to the main chart — the same box the dim
        // lives in (#chart), so it maps 1:1 in single and multi-pane mode.
        if (data && Number.isFinite(data.x)) _updatePickOverlay(data.x);
      });
      _crosshairSubscribed = true;
    } catch (e) { /* fallback below still works */ }
  }

  // Fallback: mousemove snapped to the nearest bar via convertFromPixel →
  // convertToPixel, so even when KLineChart's crosshair event stays silent
  // (crosshair hidden), the pick line still snaps to bar centers like TV.
  _pickMouseMoveHandler = (e) => {
    if (!Replay.picking) return;
    // Over a multi-TF pane → pick by that pane's bar: move the main line to
    // the main bar containing it (the cursor is a main-chart bar).
    for (const pane of _pickPanes()) {
      const body = document.getElementById(pane.containerId);
      const pr = body && body.getBoundingClientRect();
      if (!pr || e.clientX < pr.left || e.clientX > pr.right || e.clientY < pr.top || e.clientY > pr.bottom) continue;
      const ts = _pickTsAtX(pane.chart, e.clientX - pr.left);
      if (ts == null) return;
      const mx = Replay.chart ? _pickXForTs(Replay.chart, ts) : null;
      _updatePickOverlay(mx != null ? mx : -1);
      // That moment may be off the main chart's screen (a coarser pane
      // spans more time) — the main line hides and skips the pane sync, so
      // place the pane lines from the hovered time directly.
      if (!_pickDim || _pickDim.style.display === 'none') _syncPanePickDims(ts);
      return;
    }
    // x relative to the main chart (= the dim's host), not #chart-area.
    const rect = (document.getElementById('chart') || area).getBoundingClientRect();
    const x = e.clientX - rect.left;
    let snapX = x;
    try {
      const pt = Replay.chart.convertFromPixel(
        { x, y: 0 }, { paneId: 'candle_pane' });
      const p = Array.isArray(pt) ? pt[0] : pt;
      if (p && Number.isFinite(p.dataIndex)) {
        const back = Replay.chart.convertToPixel(
          [{ dataIndex: p.dataIndex, value: 0 }], { paneId: 'candle_pane' });
        if (Array.isArray(back) && back[0] && Number.isFinite(back[0].x)) {
          snapX = back[0].x;
        }
      }
    } catch (err) { /* fall back to raw x */ }
    _updatePickOverlay(snapX);
  };
  document.addEventListener('mousemove', _pickMouseMoveHandler);

  // Right-click anywhere on the chart → cancel picking.
  // Must use capture phase — drawing.js's own contextmenu listener on
  // #chart (child of #chart-area) also runs in capture and stopPropagation()s,
  // so a bubble-phase listener here never fires.
  _pickContextHandler = (e) => {
    if (!Replay.picking) return;
    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    _cancelPick();
  };
  area.addEventListener('contextmenu', _pickContextHandler, true);

  // Clicking a pane picks too (capture, so the pane's own drawing / chart
  // handlers don't see it).
  for (const pane of _pickPanes()) {
    const body = document.getElementById(pane.containerId);
    if (!body) continue;
    const onClick = (e) => {
      if (!Replay.picking) return;
      e.stopPropagation();
      e.preventDefault();
      const ts = _pickTsAtX(pane.chart, e.clientX - body.getBoundingClientRect().left);
      if (ts == null) return;
      const idx = _pickFloorIdx(Replay.displayBars, ts);
      _commitPick(Math.max(1, idx));
    };
    body.addEventListener('click', onClick, true);
    _pickPaneClicks.push([body, onClick]);
  }
}

function chartClick(e) {
  if (!Replay.picking || !Replay.chart) return;
  // Stop the click from propagating to KLineChart's internal handlers
  e.stopPropagation();
  e.preventDefault();

  const rect = e.currentTarget.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const dataIndex = _xyToDataIndex(Replay.chart, x, y, rect.width);
  _commitPick(dataIndex);
}

/** Mirror chartClick for the mini chart so picks made on the sub-pane
 *  also commit a cursor. Without this the user can see the dim
 *  follow on the mini but clicks there go nowhere — surprising,
 *  since the two charts otherwise behave like one synchronized
 *  surface. Uses MiniChart's own convertFromPixel against its local
 *  rect, then routes through the same `_commitPick` finalizer as the
 *  main click path. */
function miniChartClick(e) {
  if (!Replay.picking) return;
  const Mini = window.MiniChart;
  if (!Mini || !Mini.chart) return;
  e.stopPropagation();
  e.preventDefault();

  const rect = e.currentTarget.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;
  const dataIndex = _xyToDataIndex(Mini.chart, x, y, rect.width);
  _commitPick(dataIndex);
}

/** Shared (chart, x, y) → dataIndex resolver used by both chartClick
 *  and miniChartClick. Tries known pane IDs first, then falls back
 *  to ratio-against-visibleRange, then last-resort full-length
 *  ratio. */
function _xyToDataIndex(chart, x, y, width) {
  for (const paneId of ['candle_pane', 'pane_candle', undefined]) {
    try {
      const opts = paneId ? { paneId } : {};
      const out = chart.convertFromPixel({ x, y }, opts);
      const pt = Array.isArray(out) ? out[0] : out;
      if (pt && Number.isFinite(pt.dataIndex)) return pt.dataIndex;
    } catch (err) { /* keep trying */ }
  }
  if (chart.getVisibleRange) {
    try {
      const vr = chart.getVisibleRange();
      if (vr && Number.isFinite(vr.from) && Number.isFinite(vr.to)) {
        const ratio = Math.max(0, Math.min(1, x / width));
        return Math.round(vr.from + ratio * (vr.to - vr.from));
      }
    } catch (err) { /* fall through */ }
  }
  const ratio = Math.max(0, Math.min(1, x / width));
  return Math.round(ratio * (Replay.baseBars.length - 1));
}

/** Final stage of a pick: tear down picking UI, clamp the chosen
 *  dataIndex against backward-only re-pick rules, and commit the
 *  cursor. Shared by main + mini click paths. */
function _commitPick(dataIndex) {
  Replay.picking = false;
  _removePickOverlays();
  _restorePickCrosshair();
  document.getElementById('rep-pick-main').classList.remove('active');

  // Re-picking can only go backward. If a cursor already exists, cap
  // the click at the current cursor bar so user can't select a
  // future slot.
  let safeIdx = Math.max(1, Math.min(Replay.baseBars.length - 1, dataIndex));
  if (Number.isFinite(Replay.cursorBarIdx) && Replay.cursorBarIdx > 0) {
    safeIdx = Math.min(safeIdx, Replay.cursorBarIdx);
  }
  setCursorAtBarIdx(safeIdx);
  Replay.pickTs = Replay.cursorTimestamp;   // replay start point (Tick Path 連續 mode)
}

// Fetch a bar window from the server for the current symbol at a given TF.
async function _fetchBarsWindow(tf, params) {
  const p = new URLSearchParams({ tf, ...params });
  const symbol = window.App && window.App.currentSymbol;
  if (symbol) p.set('symbol', symbol);
  if (window.Sessions) window.Sessions.apply(p, symbol);
  const r = await fetch(`/api/ohlcv?${p}`);
  if (!r.ok) throw new Error('bar window fetch failed');
  return r.json();
}

// Fallback: random within the ALREADY-LOADED bars (old behaviour) — used if the
// full-range fetch fails.
function _randomWithinLoaded() {
  const n = Replay.baseBars.length;
  if (n < 20) return;
  const lo = Math.max(1, Math.floor(n * 0.15));
  const hi = Math.max(lo + 1, Math.floor(n * 0.85));
  setCursorAtBarIdx(lo + Math.floor(Math.random() * (hi - lo + 1)));
  Replay.pickTs = Replay.cursorTimestamp;   // replay start point (Tick Path 連續 mode)
}

// Above this many bars AFTER the cursor, a jump is treated as "deep history" and
// gets a bounded window instead of a forward tail stretching to the present.
// Must exceed the loaded window's own forward span (~2800) so a bounded session
// doesn't keep reloading on step-back.
const MAX_FORWARD_TAIL = 6000;

// Load a bounded window around `ts` into baseBars: CONTEXT past bars to the left
// + ~forward span to the right (to replay into). Lets replay operate at an
// arbitrary HISTORICAL point outside the lazy-loaded recent window — shared by
// random start AND resume-from-save. Returns the cursor index (the bar at/just
// before ts), or -1 on failure (baseBars left untouched).
async function _loadHistoryWindowAround(ts) {
  const tf = window.App && window.App.currentTF;
  const CONTEXT = 1600;               // past bars to the left
  const FORWARD_MS = 45 * 86400000;   // ~45 days of bars to replay forward into
  let [context, forward] = await Promise.all([
    _fetchBarsWindow(tf, { before: String(ts + 1), limit: String(CONTEXT) }),
    _fetchBarsWindow(tf, { start: tsToISO(ts + 1), end: tsToISO(ts + FORWARD_MS) }),
  ]);
  context = Array.isArray(context) ? context : [];
  const lastCtxTs = context.length ? context[context.length - 1].timestamp : (ts - 1);
  const fwd = (Array.isArray(forward) ? forward : []).filter(b => b.timestamp > lastCtxTs);
  // Need SOME bars total — near the very start of history there's little/no left
  // context (that's fine), so gate on the combined window, not context alone.
  if (context.length + fwd.length < 20) return -1;
  Replay.baseBars = context.concat(fwd);
  Replay.displayTfMs = parseTfMs(tf);
  return Math.max(0, context.length - 1);   // cursor = bar at/just before ts (0 at the very start)
}

// Lazy-load OLDER history while replaying (user pans left past baseBars[0]).
// Called from app.js's KLineChart loadMore callback. The trap this solves:
// applyMoreData builds a NEW array (`older.concat(dataList)`), so the chart
// stops holding Replay.displayBars — ticks mutate a detached array (main chart
// froze), and the applyNewData fallback re-binds the OLD array (older bars
// vanish again). So after the prepend we ADOPT the chart's new array as
// displayBars, prepend the same bars to baseBars, and shift every
// displayBars-relative index (cursorBarIdx, tickHistory) by the count.
let _prependInFlight = false;
async function prependOlderBars() {
  const chart = Replay.chart;
  if (!Replay.active || Replay.picking || _prependInFlight || !chart) return;
  const first = Replay.baseBars && Replay.baseBars[0];
  if (!first) { try { chart.applyMoreData([], false); } catch (e) {} return; }
  _prependInFlight = true;
  const reqBase = Replay.baseBars;   // bail if a TF switch / re-pick swaps it meanwhile
  try {
    const PAGE = 2000;
    let older = await _fetchBarsWindow(window.App && window.App.currentTF,
      { before: String(first.timestamp), limit: String(PAGE) });
    older = (Array.isArray(older) ? older : []).filter(b => b.timestamp < first.timestamp);
    if (!Replay.active || Replay.baseBars !== reqBase) return;
    if (!older.length) { chart.applyMoreData([], false); return; }
    const n = older.length;
    chart.applyMoreData(older, n >= PAGE);
    const dl = chart.getDataList && chart.getDataList();
    // Adopt the chart's new array only if it really is older + our bars.
    if (dl && dl.length === Replay.displayBars.length + n && dl[n] === Replay.displayBars[0]) {
      Replay.displayBars = dl;
    } else {
      Replay.displayBars = older.concat(Replay.displayBars);
      chart.applyNewData(Replay.displayBars, n >= PAGE);
    }
    Replay.baseBars = older.concat(Replay.baseBars);
    Replay.cursorBarIdx += n;
    for (const h of Replay.tickHistory || []) {
      if (Number.isFinite(h.cursorBarIdx)) h.cursorBarIdx += n;
    }
    if (window.Drawing && window.Drawing.reanchorOverlaysWithDataIndex) {
      window.Drawing.reanchorOverlaysWithDataIndex(Replay.baseBars);
    }
    _refreshMini();
  } catch (e) {
    console.error('[replay prepend]', e);
  } finally {
    _prependInFlight = false;
  }
}
Replay.prependOlderBars = prependOlderBars;

/** Jump the replay cursor to a RANDOM bar — the "隨機K線" training start, where
 *  you don't get to pick (and can't bias by eyeballing the setup). Picks a
 *  random point across the FULL available history (not just the lazy-loaded
 *  recent window), then loads a bounded window around it — CONTEXT bars of past
 *  to the left + a forward span to replay into on the right — into baseBars.
 *  Bounded (not full history) keeps the structure indicators fast; the live
 *  chart / App.currentBars are untouched, so exiting replay returns to now. */
async function pickRandomStart() {
  if (!Replay.active) return;
  if (Replay.picking) _cancelPick();
  const App = window.App;
  const status = document.getElementById('rep-status');
  try {
    const range = await fetch('/api/range?symbol=' + encodeURIComponent(App.currentSymbol)).then(r => r.json());
    const startMs = range && range.start ? Date.parse(range.start) : NaN;
    const endMs = range && range.end ? Date.parse(range.end) : NaN;
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) { _randomWithinLoaded(); return; }
    // random target in the middle ~76% of the whole date range
    const ts = Math.round(startMs + (0.12 + Math.random() * 0.76) * (endMs - startMs));
    const idx = await _loadHistoryWindowAround(ts);
    if (idx < 0) { _randomWithinLoaded(); return; }
    await setCursorAtBarIdx(idx);
    Replay.pickTs = Replay.cursorTimestamp;   // replay start point (Tick Path 連續 mode)
  } catch (e) {
    console.error('[replay] random-over-history failed', e);
    _randomWithinLoaded();
    return;
  }
  if (status) status.textContent = (window.I18n && window.I18n.t)
    ? window.I18n.t('replay.statusRandom') : '已跳到隨機起點';
}

// ---- Start-point mode (split button: 選擇K線 / 隨機K線) ----
const START_MODE_KEY = 'replayStartMode';
const START_MODES = ['pick', 'random', 'date', 'earliest'];
const START_MODE_LABEL = {   // trigger-button label i18n keys + fallbacks
  pick: ['replay.pickBar', '選擇K線'], random: ['replay.pickRandom', '選擇隨機K線'],
  date: ['replay.pickDate', '選擇日期'], earliest: ['replay.pickEarliest', '最早可用日期'],
};
function _loadStartMode() {
  try { const m = localStorage.getItem(START_MODE_KEY); if (START_MODES.includes(m)) return m; } catch (e) { /* */ }
  return 'pick';
}
// Set the active start mode: swap the trigger icon + label + highlight the menu.
function _setStartMode(mode) {
  if (!START_MODES.includes(mode)) return;
  Replay.startMode = mode;
  try { localStorage.setItem(START_MODE_KEY, mode); } catch (e) { /* */ }
  document.querySelectorAll('#rep-pick-main .rpk-ic').forEach(el => {
    el.classList.toggle('hidden', el.dataset.modeIcon !== mode);
  });
  const label = document.getElementById('rep-pick-label');
  if (label) {
    const [key, fallback] = START_MODE_LABEL[mode];
    label.setAttribute('data-i18n', key);   // so a language flip re-translates it
    label.textContent = (window.I18n && window.I18n.t) ? window.I18n.t(key) : fallback;
  }
  document.querySelectorAll('#rep-pick-menu .rpk-item').forEach(it => {
    it.classList.toggle('active', it.dataset.mode === mode);
  });
}
// Perform the currently-selected start mode.
function _runStartMode() {
  if (Replay.startMode === 'random') pickRandomStart();
  else if (Replay.startMode === 'date') openDateDialog();
  else if (Replay.startMode === 'earliest') jumpToFirstAvailable();
  else enterPickMode();
}
function _toggleStartMenu(open) {
  const group = document.getElementById('rep-pick-group');
  const menu = document.getElementById('rep-pick-menu');
  if (!group || !menu) return;
  const willOpen = (open != null) ? open : menu.classList.contains('hidden');
  menu.classList.toggle('hidden', !willOpen);
  group.classList.toggle('open', willOpen);
}

// ---- 選擇日期 date picker (TradingView-style, day/month/year zoom) ----
// All dates/times shown + picked are in the CHART's display timezone (ET) so they
// match the x-axis — NOT the browser's local tz. Selection is stored as plain ET
// Y/M/D + a "HH:mm" string; we convert ET wall-time → UTC ms only when jumping.
const DP = { zoom: 'day', y: 0, mo: 0, d: 1, viewY: 0, viewM: 0, decade: 0, minMs: 0, maxMs: 0, time: '00:00' };
const _DOW = ['週一', '週二', '週三', '週四', '週五', '週六', '週日'];
const _MON = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];
const _pad2 = n => String(n).padStart(2, '0');
const DP_TZ = 'America/New_York';
// UTC ms → ET calendar parts.
function _etParts(ms) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: DP_TZ, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(ms).reduce((a, x) => { a[x.type] = x.value; return a; }, {});
  return { y: +p.year, mo: +p.month - 1, d: +p.day, hh: +p.hour, mm: +p.minute };
}
// ET wall-clock (y,mo,d,hh,mm) → UTC ms (one-step offset correction; the ~1h DST
// gap ambiguity is irrelevant for a replay jump).
function _etWallToMs(y, mo, d, hh, mm) {
  const guess = Date.UTC(y, mo, d, hh, mm);
  const et = _etParts(guess);
  return guess - (Date.UTC(et.y, et.mo, et.d, et.hh, et.mm) - guess);
}
const _etDayStart = (y, mo, d) => _etWallToMs(y, mo, d, 0, 0);
const _etDayEnd = (y, mo, d) => _etWallToMs(y, mo, d, 23, 59) + 59999;

async function openDateDialog() {
  if (!Replay.active) return;
  if (Replay.picking) _cancelPick();
  const modal = document.getElementById('rep-date-modal');
  if (!modal) return;
  try {
    const range = await fetch('/api/range?symbol=' + encodeURIComponent(window.App.currentSymbol)).then(r => r.json());
    DP.minMs = range && range.start ? Date.parse(range.start) : 0;
    DP.maxMs = range && range.end ? Date.parse(range.end) : Date.now();
  } catch (e) { DP.minMs = 0; DP.maxMs = Date.now(); }
  const seed = Number.isFinite(Replay.cursorTimestamp) ? Replay.cursorTimestamp : DP.maxMs;
  const p = _etParts(seed);
  DP.y = p.y; DP.mo = p.mo; DP.d = p.d; DP.viewY = p.y; DP.viewM = p.mo;
  DP.decade = Math.floor(p.y / 20) * 20; DP.zoom = 'day';
  DP.time = _pad2(p.hh) + ':' + _pad2(p.mm);
  document.getElementById('rdp-time-field').value = DP.time;
  _renderDatePicker(); _buildTimeMenu();
  modal.classList.remove('hidden');
}
function closeDateDialog() {
  const m = document.getElementById('rep-date-modal'); if (m) m.classList.add('hidden');
  const tm = document.getElementById('rdp-time-menu'); if (tm) tm.classList.add('hidden');
}

function _renderDatePicker() {
  const head = document.getElementById('rdp-head'), grid = document.getElementById('rdp-grid');
  if (!head || !grid) return;
  grid.innerHTML = ''; grid.className = 'rdp-grid ' + DP.zoom;
  document.getElementById('rdp-date-field').value = `${DP.y}-${_pad2(DP.mo + 1)}-${_pad2(DP.d)}`;
  const mk = (cls, txt) => { const c = document.createElement('div'); c.className = 'rdp-cell ' + cls; c.textContent = txt; return c; };

  if (DP.zoom === 'day') {
    head.textContent = `${_MON[DP.viewM]} ${DP.viewY}`;
    for (const d of _DOW) grid.appendChild(mk('dow', d));
    const lead = (new Date(DP.viewY, DP.viewM, 1).getDay() + 6) % 7;   // Mon-first (weekday is tz-agnostic)
    for (let i = 0; i < lead; i++) grid.appendChild(mk('empty', ''));
    const days = new Date(DP.viewY, DP.viewM + 1, 0).getDate();
    for (let d = 1; d <= days; d++) {
      const cell = mk('', d);
      const inRange = _etDayEnd(DP.viewY, DP.viewM, d) >= DP.minMs && _etDayStart(DP.viewY, DP.viewM, d) <= DP.maxMs;
      if (!inRange) cell.classList.add('disabled');
      if (DP.y === DP.viewY && DP.mo === DP.viewM && DP.d === d) cell.classList.add('selected');
      if (inRange) cell.addEventListener('click', () => { DP.y = DP.viewY; DP.mo = DP.viewM; DP.d = d; _renderDatePicker(); });
      grid.appendChild(cell);
    }
  } else if (DP.zoom === 'month') {
    head.textContent = String(DP.viewY);
    for (let m = 0; m < 12; m++) {
      const cell = mk('', _MON[m]);
      const lastD = new Date(DP.viewY, m + 1, 0).getDate();
      const inRange = _etDayEnd(DP.viewY, m, lastD) >= DP.minMs && _etDayStart(DP.viewY, m, 1) <= DP.maxMs;
      if (!inRange) cell.classList.add('disabled');
      if (DP.y === DP.viewY && DP.mo === m) cell.classList.add('selected');
      if (inRange) cell.addEventListener('click', () => { DP.viewM = m; DP.zoom = 'day'; _renderDatePicker(); });
      grid.appendChild(cell);
    }
  } else {   // year
    head.textContent = `${DP.decade} - ${DP.decade + 19}`;
    for (let i = 0; i < 20; i++) {
      const y = DP.decade + i, cell = mk('', y);
      const inRange = _etDayEnd(y, 11, 31) >= DP.minMs && _etDayStart(y, 0, 1) <= DP.maxMs;
      if (!inRange) cell.classList.add('disabled');
      if (DP.viewY === y) cell.classList.add('selected');
      if (inRange) cell.addEventListener('click', () => { DP.viewY = y; DP.zoom = 'month'; _renderDatePicker(); });
      grid.appendChild(cell);
    }
  }
}
// Head click drills UP a zoom level (day→month→year); arrows page within a level.
function _dpHeadClick() {
  if (DP.zoom === 'day') DP.zoom = 'month';
  else if (DP.zoom === 'month') { DP.zoom = 'year'; DP.decade = Math.floor(DP.viewY / 20) * 20; }
  _renderDatePicker();
}
function _dpNav(dir) {
  if (DP.zoom === 'day') { DP.viewM += dir; if (DP.viewM < 0) { DP.viewM = 11; DP.viewY--; } if (DP.viewM > 11) { DP.viewM = 0; DP.viewY++; } }
  else if (DP.zoom === 'month') DP.viewY += dir;
  else DP.decade += dir * 20;
  _renderDatePicker();
}
function _buildTimeMenu() {
  const menu = document.getElementById('rdp-time-menu'); if (!menu) return;
  menu.innerHTML = '';
  // Seconds TFs (spec §11) round to 0 min → clamp to a 1-minute picker.
  let stepMin = Math.max(1, Math.round(parseTfMs(window.App.currentTF) / 60000));
  if (!(stepMin > 0) || stepMin >= 1440) stepMin = 1440;
  const times = stepMin >= 1440 ? ['00:00'] : [];
  if (stepMin < 1440) for (let m = 0; m < 1440; m += stepMin) times.push(_pad2(Math.floor(m / 60)) + ':' + _pad2(m % 60));
  for (const t of times) {
    const o = document.createElement('div'); o.className = 'rdp-time-opt' + (t === DP.time ? ' sel' : ''); o.textContent = t;
    o.addEventListener('click', () => {
      DP.time = t; document.getElementById('rdp-time-field').value = t;
      menu.classList.add('hidden');
    });
    menu.appendChild(o);
  }
}
async function _dpConfirm() {
  const [hh, mm] = DP.time.split(':').map(Number);
  const chosen = _etWallToMs(DP.y, DP.mo, DP.d, hh, mm);   // ET wall-time → UTC ms
  const clamped = Math.max(DP.minMs, Math.min(DP.maxMs, chosen));
  closeDateDialog();
  await setCursorAtTimestamp(clamped);
  Replay.pickTs = Replay.cursorTimestamp;   // replay start point (Tick Path 連續 mode)
}
// "最早可用日期" — jump replay to the very first available bar.
async function jumpToFirstAvailable() {
  if (!Replay.active) return;
  if (Replay.picking) _cancelPick();
  try {
    const range = await fetch('/api/range?symbol=' + encodeURIComponent(window.App.currentSymbol)).then(r => r.json());
    const minMs = range && range.start ? Date.parse(range.start) : null;
    if (minMs == null) { _randomWithinLoaded(); return; }
    await setCursorAtTimestamp(minMs);
    Replay.pickTs = Replay.cursorTimestamp;   // replay start point (Tick Path 連續 mode)
  } catch (e) { console.error('[replay] first-available failed', e); }
}

// ---- Init ----
function init(chart) {
  Replay.chart = chart;
  _startBarCountdown();   // bar-close countdown tag (tick mode only; hides itself otherwise)

  document.getElementById('btn-replay').addEventListener('click', () => {
    if (Replay.active) exitReplay();
    else enterReplay();
  });

  // Start-point split button: main runs the selected mode; caret opens the menu;
  // picking a mode swaps the icon/label and runs it (TradingView-style).
  _setStartMode(_loadStartMode());
  const pickMain = document.getElementById('rep-pick-main');
  const pickCaret = document.getElementById('rep-pick-caret');
  const pickMenu = document.getElementById('rep-pick-menu');
  if (pickMain) pickMain.addEventListener('click', () => { _toggleStartMenu(false); _runStartMode(); });
  if (pickCaret) pickCaret.addEventListener('click', (e) => { e.stopPropagation(); _toggleStartMenu(); });
  if (pickMenu) pickMenu.querySelectorAll('.rpk-item').forEach(it => {
    it.addEventListener('click', (e) => {
      e.stopPropagation();
      // "最新K棒" is a one-shot NAVIGATION action, NOT a persisted start mode:
      // return to the latest bar WITHOUT counting as replay progress. In a live
      // browse → App.goToLatest; in replay → view-only scroll to the cursor
      // (no cursor move / no record wipe).
      if (it.dataset.mode === 'latest') {
        _toggleStartMenu(false);
        if (window.App && window.App.browsing && window.App.goToLatest) window.App.goToLatest();
        else Replay.scrollViewToCursor();
        return;
      }
      _setStartMode(it.dataset.mode);
      _toggleStartMenu(false);
      _runStartMode();
    });
  });
  document.addEventListener('click', (e) => {
    const group = document.getElementById('rep-pick-group');
    if (group && !group.contains(e.target)) _toggleStartMenu(false);
    // close the date picker's time dropdown on any click outside the time field
    const tm = document.getElementById('rdp-time-menu');
    const tw = e.target.closest && e.target.closest('.rdp-input-wrap');
    if (tm && !tm.classList.contains('hidden') && !(tw && tw.contains(document.getElementById('rdp-time-menu')))) tm.classList.add('hidden');
  });

  // Date picker controls
  const _dpBtn = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
  _dpBtn('rdp-close', closeDateDialog);
  _dpBtn('rdp-cancel', closeDateDialog);
  _dpBtn('rdp-ok', _dpConfirm);
  _dpBtn('rdp-first', () => { closeDateDialog(); jumpToFirstAvailable(); });
  _dpBtn('rdp-prev', () => _dpNav(-1));
  _dpBtn('rdp-next', () => _dpNav(1));
  _dpBtn('rdp-head', _dpHeadClick);
  const timeField = document.getElementById('rdp-time-field');
  if (timeField) timeField.addEventListener('click', (e) => {
    e.stopPropagation();
    const tm = document.getElementById('rdp-time-menu');
    if (tm) { tm.classList.toggle('hidden'); const sel = tm.querySelector('.rdp-time-opt.sel'); if (sel && !tm.classList.contains('hidden')) sel.scrollIntoView({ block: 'center' }); }
  });

  document.getElementById('rep-play').addEventListener('click', togglePlay);
  document.getElementById('rep-step-back').addEventListener('click', () => stepBack(false));
  document.getElementById('rep-step').addEventListener('click', async () => {
    if (_isTickMode()) { await _stepForwardTick(); return; }
    await ensureSubBarsReady();
    tick();
  });
  document.getElementById('rep-end').addEventListener('click', jumpToEnd);
  document.getElementById('rep-exit').addEventListener('click', exitReplay);

  document.getElementById('rep-speed').addEventListener('change', (e) => {
    // 實際時間 = 1:1 with the market clock. With tick data it plays 逐筆 at
    // 1x (every print at its own time, gaps/breaks still skipped); without,
    // each bar sub-step takes its real duration (1m step = 1 real minute).
    Replay.realTime = e.target.value === 'rt';
    Replay.speed = Replay.realTime ? 1 : parseFloat(e.target.value);
    const sub = document.getElementById('rep-subtf');
    if (Replay.realTime && Replay.active && !_isTickMode() && _hasTickData()
        && sub && [...sub.options].some(o => o.value === 'tick' && !o.disabled)) {
      sub.value = 'tick';
      sub.dispatchEvent(new Event('change'));   // its handler pauses; replay resumes on play
      return;
    }
    if (Replay.playing) { pause(); play(); }
  });

  document.getElementById('rep-subtf').addEventListener('change', async (e) => {
    if (!Replay.active) return;
    // The dropdown now controls PACING only — Replay._paceTfMs — never
    // the actual simulation precision (Replay.subTf) directly. It used
    // to: picking "3" here used to set Replay.subTf = "3" outright,
    // silently dropping fill-time precision back to 3-minute boundaries
    // even with a 1-minute pane open (the "should be 06:17, still shows
    // 06:15" bug — autoAlignSubTf only re-corrects on a PANE mutation,
    // which a manual dropdown pick doesn't trigger). Recomputing subTf
    // via _autoPickSubTf right after keeps precision pane-optimal
    // regardless of what pace the user just picked; _applySubTf's own
    // no-op guard means this only actually touches Replay.subTf when
    // the recomputed value is genuinely different, so it can't stomp on
    // itself. The dropdown's own displayed value stays whatever the
    // user just picked (native <select> behavior) even when it now
    // differs from Replay.subTf — that's intentional: it reflects pace,
    // not precision.
    if (e.target.value === 'tick') {
      // 逐筆 is both pace (sim clock) and precision — no auto-pick.
      Replay._paceTfMs = null;
      await _applySubTf('tick');
      return;
    }
    Replay._paceTfMs = parseTfMs(e.target.value);
    const displayTf = (window.App && window.App.currentTF) || Replay.subTf;
    await _applySubTf(_autoPickSubTf(displayTf));
  });

  // Click to pick
  document.getElementById('chart').addEventListener('click', chartClick, true);
  // Mirror click handler on the mini chart so picks made there also
  // commit. Capture phase + early `Replay.picking` check means
  // klinecharts' own click handlers still see the event when not in
  // picking mode (mini stays interactive for pan/zoom).
  const miniHost = document.getElementById('mini-chart');
  if (miniHost) {
    miniHost.addEventListener('click', miniChartClick, true);
  }

  // Hotkeys
  document.addEventListener('keydown', (e) => {
    const tag = (document.activeElement || {}).tagName;
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(tag)) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    // Replay toggle is now Shift+R — plain 'r' is captured by app.js's
    // symbol-search letter trigger, so we'd double-fire (open replay
    // AND open symbol search) without the modifier.
    if (e.shiftKey && (e.key === 'R' || e.code === 'KeyR')) {
      if (Replay.active) exitReplay();
      else enterReplay();
      e.preventDefault();
    }
    if (e.key === ' ' && Replay.active) {
      togglePlay();
      e.preventDefault();
    }
    // TradingView-style replay step shortcuts (no modifier needed):
    //   . (period)  → step forward one sub-bar
    //   , (comma)   → step back one sub-bar
    // Arrow keys are left to KLineChart for panning.
    if (Replay.active && !e.ctrlKey && !e.altKey && !e.metaKey) {
      if (e.key === '.' || e.key === '>' || e.code === 'Period') {
        if (_isTickMode()) _stepForwardTick(e.shiftKey || e.key === '>');
        else (async () => { await ensureSubBarsReady(); tick(); })();
        e.preventDefault();
      } else if (e.key === ',' || e.key === '<' || e.code === 'Comma') {
        stepBack(e.shiftKey || e.key === '<');
        e.preventDefault();
      }
    }
  });

  // Make replay bar draggable — start drag on any mousedown that's not on
  // a button / select (so clicks on controls still work as clicks).
  makeReplayBarDraggable();
}

function makeReplayBarDraggable() {
  const bar = document.getElementById('replay-bar');
  if (!bar) return;
  let dragging = false, startX, startY, startLeft, startTop;
  bar.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest('button, select, input')) return;   // leave controls alone
    const rect = bar.getBoundingClientRect();
    dragging = true;
    startX = e.clientX; startY = e.clientY;
    startLeft = rect.left; startTop = rect.top;
    // Pin via left/top, kill the centering transform
    bar.style.left = startLeft + 'px';
    bar.style.top  = startTop + 'px';
    bar.style.bottom = 'auto';
    bar.style.transform = 'none';
    document.body.style.userSelect = 'none';
    e.preventDefault();
  });
  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    bar.style.left = (startLeft + e.clientX - startX) + 'px';
    bar.style.top  = (startTop  + e.clientY - startY) + 'px';
  });
  document.addEventListener('mouseup', () => {
    if (dragging) document.body.style.userSelect = '';
    dragging = false;
  });
}

Replay.init = init;
Replay.parseTfMs = parseTfMs;
Replay.onTFChanged = onTFChanged;
Replay.tick = tick;
Replay.stepBack = stepBack;
// Called by pane_manager.js after any pane mutation (add / remove /
// TF change / multi-pane turned on) while replay is active, so the
// sub-tick granularity stays correct for whatever panes are open NOW
// — see _autoPickSubTf's doc comment for the actual rule. No-op when
// replay isn't active (pane changes outside replay don't need this;
// the next enterReplay() picks up the current panes via
// syncSubTfOptions anyway) or the pick doesn't change anything.
Replay.autoAlignSubTf = async function () {
  if (!Replay.active || !window.App) return;
  if (_isTickMode()) return;      // 逐筆 is already finer than any pane
  await _applySubTf(_autoPickSubTf(window.App.currentTF));
};
// Exposed so app.js can orchestrate symbol switches cleanly:
Replay.saveReplayState = saveReplayState;
Replay.loadReplayState = loadReplayState;
Replay.clearReplayState = clearReplayState;
Replay._doExitReplay = _doExitReplay;
// Silent restore path — skips the continue/restart dialog. Used when the
// user switches to a symbol that already has a saved replay.
Replay.enterReplayRestore = async function (saved) {
  const App = window.App;
  if (!App || !App.currentBars.length) return;
  Replay.baseBars = App.currentBars.slice();
  Replay.displayBars = Replay.baseBars.slice();
  Replay.subBars = [];
  Replay.cursorIdx = 0;
  Replay.cursorTimestamp = null;
  Replay.maxCursorTs = null;       // §3.2.3 — restore path will re-bump via setCursorAtTimestamp below
  Replay.inProgressBar = null;
  Replay.tickHistory = [];
  Replay.displayTfMs = parseTfMs(App.currentTF);
  await _ensureTickCoverage(App.currentSymbol);
  syncSubTfOptions(App.currentTF);
  // See enterReplay's own comment: a saved subTf only overrides the
  // auto-pick when no multi-timeframe panes are open right now (逐筆 is
  // finer than any pane, so it's always kept).
  if (saved && saved.subTf === 'tick') {
    _selectTickIf(true);
  } else if (saved && saved.subTf && !_finestPaneMs()) {
    const sel = document.getElementById('rep-subtf');
    if (sel && [...sel.options].some(o => o.value === saved.subTf)) sel.value = saved.subTf;
  }
  Replay.subTf = document.getElementById('rep-subtf').value;
  Replay.subTfMs = parseTfMs(Replay.subTf);
  Replay.active = true;
  document.getElementById('replay-bar').classList.remove('hidden');
  document.getElementById('btn-replay').classList.add('active');
  if (saved && saved.cursorTimestamp) {
    await setCursorAtTimestamp(saved.cursorTimestamp);
    Replay.pickTs = Replay.cursorTimestamp;   // replay start point (Tick Path 連續 mode)
  }
  updateStatus();
};
