/**
 * pane_manager.js — multi-timeframe pane layout
 *
 * Shows 3+ independent KLineChart instances side by side, each with its
 * own timeframe, so the user can watch several frequencies at once
 * during both live browsing and replay.
 *
 * Pane 0 is always the EXISTING #chart — all drawing tools, persistence
 * and sim overlays keep working on it exactly as before; extra panes
 * are their own chart instances with a mirrored copy of the main
 * chart's structure indicators (see _mirrorIndicators) and no order
 * ticket / manual drawing tools of their own yet.
 *
 * Replay sync (see onReplayStatusUpdate / onReplaySubTick): while
 * Replay is active, each pane whose own TF is >= the replay's current
 * sub-tick granularity (Replay.subTfMs) gets a proper LIVE forming bar,
 * updated on every sub-tick exactly like the main chart's — just via
 * the public applyNewData() instead of tick()'s private-KLineChart-API
 * in-place redraw (that optimization was judged too risky to replicate
 * per-pane; applyNewData is the same fallback tick() itself uses when
 * the private path is unavailable, so it's a proven-safe code path,
 * just not the fastest one — fine for a handful of panes).
 *
 * A pane whose TF is FINER than Replay.subTfMs can't be aggregated
 * accurately from the current tick stream (each sub-tick would already
 * span more than one of that pane's bars) — those panes fall back to
 * showing only FULLY COMPLETE bars up to the cursor, refreshed once
 * per status update rather than live per sub-tick; lagging the cursor
 * by up to one pane-TF period. Lower the replay toolbar's sub-tick TF
 * (next to the play controls) to bring such a pane fully live.
 * Never shows anything past the cursor either way (verified
 * anti-spoiler-safe — see _completeBarsUpTo).
 */
(function () {
  /** Filter `bars` (ascending, one TF) down to only bars whose FULL
   *  period has elapsed at-or-before `cursorTs`. Replay.cursorTimestamp
   *  (per replay.js's own convention) points at the NEXT unplayed
   *  sub-bar, so a bar is complete only once something AFTER it has
   *  started — the bar containing/after the cursor is always excluded,
   *  never partially shown. Pure, no side effects. */
  function _completeBarsUpTo(bars, cursorTs) {
    if (!Array.isArray(bars) || !bars.length || !Number.isFinite(cursorTs)) return [];
    let i = 0;
    while (i < bars.length && bars[i].timestamp < cursorTs) i++;
    if (i < bars.length && bars[i].timestamp === cursorTs) return bars.slice(0, i);
    return bars.slice(0, Math.max(0, i - 1));
  }

  /** Same binary search as replay.js's findDisplayBarStart, generalized
   *  to any bars array: largest bar.timestamp <= ts, i.e. "which bar
   *  (at `bars`'s own TF) does timestamp ts fall into". Used to bin an
   *  incoming sub-tick into a pane's own TF bucket during live replay
   *  aggregation (_aggregatePaneTick) — reuses REAL, already-correctly-
   *  resampled bar boundaries from the server rather than computing
   *  period boundaries by hand (which breaks for ET-aligned D/W/M TFs). */
  function _findBarStart(bars, ts) {
    if (!bars || !bars.length) return null;
    let lo = 0, hi = bars.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].timestamp > ts) hi = mid - 1;
      else lo = mid + 1;
    }
    return hi >= 0 ? bars[hi].timestamp : null;
  }


  const LAYOUT_SLOTS = { cols3: 3, mainstack: 3, quad: 4 };
  const DEFAULT_LAYOUT = 'cols3';
  // Full catalog offered in the "manage saved frequencies" popover,
  // grouped for readability. Same TF grammar as the main chart's
  // #tf-popup: bare digits = minutes, m/h/d/w suffix = month/hour/day/week.
  const TF_CATALOG_GROUPS = [
    { label: 'panes.tfGroupMinutes', tfs: ['1', '3', '5', '15', '30', '45'] },
    { label: 'panes.tfGroupHours', tfs: ['1h', '2h', '4h'] },
    { label: 'panes.tfGroupDaysUp', tfs: ['1d', '1w', '1m'] },
  ];
  // Quick-pick pills shown on EVERY pane's header — one shared, saved
  // set (not per-pane), edited via the ☰ manage popover. Values are
  // drawn from the catalog (so every default pill is also toggleable
  // there). Persisted in localStorage so the user's picks survive a
  // reload, same convention as this codebase's other saved-preset UI
  // (drawing.js's chart-settings template popover — see
  // loadChartSettings/saveChartSettings for the pattern this mirrors).
  const DEFAULT_SAVED_TFS = ['1', '5', '15', '1h', '1d'];
  const SAVED_TFS_STORAGE_KEY = 'chart_viewer_pane_saved_tfs_v1';

  function _loadSavedTfs() {
    try {
      const raw = localStorage.getItem(SAVED_TFS_STORAGE_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.every((t) => typeof t === 'string')) return arr;
      }
    } catch (e) {}
    return DEFAULT_SAVED_TFS.slice();
  }
  function _persistSavedTfs() {
    try { localStorage.setItem(SAVED_TFS_STORAGE_KEY, JSON.stringify(SAVED_TFS)); } catch (e) {}
  }
  const SAVED_TFS = _loadSavedTfs(); // shared across every pane

  // Pane history paging: one page = the initial load size; a pane stops
  // paging older history past PANE_MAX_BARS, and one sync request pages
  // at most PANE_MAX_PAGES times (a 15m main chart centered days back
  // would otherwise make a 1m pane page without end).
  const PANE_PAGE = 1500;
  const PANE_MAX_BARS = 60000;
  const PANE_MAX_PAGES = 40;

  // Per-pane indicator visibility / params. A pane follows the main chart's
  // settings for an indicator until the user changes that indicator ON the
  // pane (eye / gear in the pane's own legend); from then on it keeps its
  // own. Saved per TIMEFRAME + indicator instance ("5|break_marker_1"), so a
  // structure indicator tuned on a 5m pane is reused by any 5m pane — its
  // parameters are usually timeframe-specific anyway. Add / remove stay
  // global (the topbar library adds to every chart; trash removes from all).
  const PANE_IND_KEY = 'chart_viewer_pane_ind_overrides_v1';
  let _paneIndOverrides = (() => {
    try { return JSON.parse(localStorage.getItem(PANE_IND_KEY) || '{}') || {}; } catch (e) { return {}; }
  })();
  function _savePaneIndOverrides() {
    try { localStorage.setItem(PANE_IND_KEY, JSON.stringify(_paneIndOverrides)); } catch (e) {}
  }

  // Time-synced scrolling toggle (layout bar: 同步時間), remembered.
  const SYNC_TIME_STORAGE_KEY = 'chart_viewer_pane_sync_time_v1';
  function _loadSyncTime() {
    try { return localStorage.getItem(SYNC_TIME_STORAGE_KEY) === '1'; } catch (e) { return false; }
  }

  /** Fractional data index -> timestamp on `bars` (ascending, one TF):
   *  interpolates inside a bar, extrapolates by the edge bar spacing past
   *  either end (the empty area right of the last bar, or left of the
   *  first). null when there are no bars. */
  function _tsAtIndex(bars, idx) {
    const n = bars.length;
    if (!n || !Number.isFinite(idx)) return null;
    if (n === 1) return bars[0].timestamp;
    if (idx <= 0) return bars[0].timestamp + idx * (bars[1].timestamp - bars[0].timestamp);
    if (idx >= n - 1) return bars[n - 1].timestamp + (idx - (n - 1)) * (bars[n - 1].timestamp - bars[n - 2].timestamp);
    const i = Math.floor(idx), f = idx - i;
    return bars[i].timestamp + f * (bars[i + 1].timestamp - bars[i].timestamp);
  }
  /** Inverse of _tsAtIndex: timestamp -> fractional data index on `bars`. */
  function _indexAtTs(bars, ts) {
    const n = bars.length;
    if (!n || !Number.isFinite(ts)) return null;
    if (n === 1) return 0;
    if (ts <= bars[0].timestamp) return (ts - bars[0].timestamp) / (bars[1].timestamp - bars[0].timestamp);
    if (ts >= bars[n - 1].timestamp) return (n - 1) + (ts - bars[n - 1].timestamp) / (bars[n - 1].timestamp - bars[n - 2].timestamp);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (bars[mid].timestamp <= ts) lo = mid; else hi = mid; }
    return lo + (ts - bars[lo].timestamp) / (bars[hi].timestamp - bars[lo].timestamp);
  }

  const PaneManager = {
    active: false,
    layout: DEFAULT_LAYOUT,
    panes: [],       // extra panes only; [{id, tf, chart, container}]
    _nextId: 1,
    _hoveredPaneId: null, // null = main chart (#chart) is under the cursor
    syncTime: _loadSyncTime(),
    _syncingTime: false,

    getHoveredPaneId() { return this._hoveredPaneId; },

    /** Outline whichever pane the TF popup is currently targeting, so
     *  it's unambiguous which pane's frequency is about to change.
     *  Called from app.js's tf-popup show/hide/commit. */
    highlightPane(paneId) {
      document.querySelectorAll('.pane-cell.tf-targeting').forEach((el) => el.classList.remove('tf-targeting'));
      if (paneId == null) return;
      const cell = document.querySelector(`.pane-cell[data-pane-id="${paneId}"]`);
      if (cell) cell.classList.add('tf-targeting');
    },

    init() {
      const toggleBtn = document.getElementById('btn-multipane');
      const exitBtn = document.getElementById('pane-exit-btn');
      const addBtn = document.getElementById('pane-add-btn');
      if (toggleBtn) toggleBtn.addEventListener('click', () => this.toggle());
      if (exitBtn) exitBtn.addEventListener('click', () => this.setActive(false));
      if (addBtn) addBtn.addEventListener('click', () => this.addPane());
      document.querySelectorAll('.pane-layout-opt[data-layout]').forEach((btn) => {
        btn.addEventListener('click', () => this.setLayout(btn.getAttribute('data-layout')));
      });
      const syncBtn = document.getElementById('pane-sync-btn');
      if (syncBtn) {
        syncBtn.classList.toggle('active', this.syncTime);
        syncBtn.addEventListener('click', () => this.setSyncTime(!this.syncTime));
      }
      this._updateLayoutButtons();
      // Every pane is a real KLineChart canvas — like the main chart
      // (app.js's own window resize listener) each needs an explicit
      // .resize() on window resize, not just at creation time.
      window.addEventListener('resize', () => this._resizeAll());
      // Hover-to-target: the main chart's digit-buffer TF popup
      // (app.js TfInput) targets whichever pane the mouse is over when
      // typing starts — no click needed, matching how the main chart
      // has always worked (just type digits). Hovering #chart itself
      // resets the target back to the main chart.
      const mainChartEl = document.getElementById('chart');
      if (mainChartEl) mainChartEl.addEventListener('mouseenter', () => { this._hoveredPaneId = null; });
      // Indicators added / removed / re-configured on the main chart follow
      // onto every open pane live (not just a snapshot at pane creation).
      if (window.IndicatorManager && window.IndicatorManager.onChange) {
        window.IndicatorManager.onChange(() => this._syncAllPaneIndicators());
      }
      // 全盤/日盤/夜盤 switch (sessions.js): every pane refetches through
      // App.fetchOHLCV, which now carries the new ?session= filter.
      window.addEventListener('app:sessionChanged', () => {
        for (const p of this.panes || []) { p._replayBaseBars = null; this._loadPaneData(p); }
      });
    },

    // ---------- Time-synced scrolling ----------
    // With 同步時間 on, panning or zooming ANY chart (main or a pane)
    // moves every other open chart so the same moment sits at its RIGHT
    // EDGE. Right edge, not center: the charts are about the same width
    // but a coarser TF spans more time, so with centers aligned a 5m pane
    // reached far past the main chart's last visible bar ("shows the
    // future"). Edge-aligned, a coarser chart only reaches further BACK.
    // Aligned by TIME, not by bar count or pixels —
    // the charts run different timeframes, so "10 bars" means a
    // different span on each. KLineChart fires onScroll / onZoom
    // synchronously, so one _syncingTime guard stops the follow-up
    // scrolls from echoing back (same pattern as mini_chart.js).

    setSyncTime(on) {
      this.syncTime = !!on;
      try { localStorage.setItem(SYNC_TIME_STORAGE_KEY, this.syncTime ? '1' : '0'); } catch (e) {}
      const btn = document.getElementById('pane-sync-btn');
      if (btn) btn.classList.toggle('active', this.syncTime);
      // Turning it on lines everything up with the main chart right away.
      if (this.syncTime && window.App && window.App.chart) this._syncTimeFrom(window.App.chart);
    },

    /** Subscribe a chart (main or pane) to the time-sync — once per instance. */
    _wireTimeSync(chart) {
      if (!chart || chart._paneTimeSyncWired || !chart.subscribeAction) return;
      chart._paneTimeSyncWired = true;
      const follow = () => {
        if (!this.syncTime || !this.active || this._syncingTime) return;
        this._syncTimeFrom(chart);
      };
      chart.subscribeAction('onScroll', follow);
      chart.subscribeAction('onZoom', follow);
    },

    /** Timestamp at the RIGHT EDGE of `chart`'s plot area. A bar is taken
     *  to cover its whole period (a 5m bar 12:10 spans 12:10–12:15 across
     *  its pixel width), so charts of different TF line up on real time,
     *  not on bar-start times half a bar apart.
     *  Widths here (and in _scrollChartToTs / the resize anchor) are the
     *  plot area ONLY — getSize(paneId, 'main'). The bare getSize(paneId)
     *  includes the ~60px price axis, which put the "center" ~30px right of
     *  the plot's middle: a bias of 30px / barSpace bars, i.e. a different
     *  amount of TIME per timeframe, so the charts were aligned on
     *  different moments (worse the coarser the TF). */
    _edgeTs(chart) {
      try {
        const size = chart.getSize('candle_pane', 'main');
        const bars = chart.getDataList();
        if (!size || !(size.width > 0) || !bars.length) return null;
        const cx = size.width;
        const p = chart.convertFromPixel({ x: cx, y: 0 }, { paneId: 'candle_pane' });
        const idx = p && (Array.isArray(p) ? p[0] : p).dataIndex;
        if (!Number.isFinite(idx)) return null;
        // convertFromPixel snaps to a whole bar — recover the sub-bar
        // offset so a slow drag moves the other charts smoothly.
        const barW = this._barWidth(chart);
        const px = chart.convertToPixel({ dataIndex: idx, value: 0 }, { paneId: 'candle_pane' });
        const frac = (barW > 0 && px && Number.isFinite(px.x)) ? (cx - px.x) / barW : 0;
        // +0.5: bar i's left edge is its open time, its right edge the
        // next bar's open (see the doc comment).
        return _tsAtIndex(bars, idx + frac + 0.5);
      } catch (e) { return null; }
    },

    _barWidth(chart) {
      const bs = chart.getBarSpace && chart.getBarSpace();
      return typeof bs === 'number' ? bs : (bs && bs.bar) || 0;
    },

    /** Scroll every OTHER open chart so `src`'s right-edge moment sits at its right edge. */
    _syncTimeFrom(src) {
      const ts = this._edgeTs(src);
      if (!Number.isFinite(ts)) return;
      const main = window.App && window.App.chart;
      this._syncingTime = true;
      try {
        if (main && main !== src) this._scrollChartToTs(main, ts);
        for (const pane of this.panes) {
          const dst = pane.chart;
          if (!dst || dst === src) continue;
          this._scrollChartToTs(dst, ts);
          // The moment is older than this pane's first bar — page older
          // history in (async; re-syncs when it lands).
          const bars = dst.getDataList();
          if (bars.length && ts < bars[0].timestamp && !pane._noMoreOlder) this._ensurePaneCovers(pane, ts);
        }
      } finally {
        this._syncingTime = false;
      }
    },

    _scrollChartToTs(chart, ts) {
      try {
        const size = chart.getSize('candle_pane', 'main');
        const bars = chart.getDataList();
        if (!size || !(size.width > 0) || !bars.length) return;
        const t = _indexAtTs(bars, ts);
        if (!Number.isFinite(t)) return;
        const idx = t - 0.5;                  // time position → bar-centre index (see _edgeTs)
        const i = Math.floor(idx);
        const px = chart.convertToPixel({ dataIndex: i, value: 0 }, { paneId: 'candle_pane' });
        if (!px || !Number.isFinite(px.x)) return;
        const x = px.x + (idx - i) * this._barWidth(chart);
        const delta = size.width - x;         // +delta shifts bars right
        if (Math.abs(delta) >= 0.5) chart.scrollByDistance(delta, 0);
      } catch (e) { /* ignore */ }
    },

    // ---------- Older history for a pane ----------
    // A pane only fetches its latest PANE_PAGE bars when created (1500 ×
    // 1 min ≈ the last day), and unlike the main chart it had no lazy
    // load — so a time-synced scroll (or a manual pan) to a moment before
    // its first bar showed an empty pane. _loadOlderPaneBars prepends one
    // older page; _ensurePaneCovers keeps paging (bounded) until the
    // pane reaches a target time.

    /** Fetch one page of bars older than the pane's first bar and prepend
     *  it. Replay-aware: in replay the pane's data is its own window
     *  (_replayBaseBars / _replayDisplayBars) re-applied on every update,
     *  so the page is spliced into those arrays — everything prepended is
     *  older than the window, so nothing past the cursor can leak. Returns
     *  (a promise of) true if bars were added.
     *
     *  A page already in flight (e.g. KLineChart's loadMore fired by a
     *  drag) is JOINED, not reported as "nothing added": _ensurePaneCovers
     *  treated that instant false as "no progress", re-synced, and asked
     *  again — an endless microtask ping-pong that never yielded to the
     *  event loop, so the in-flight fetch could never resolve and the page
     *  froze (millions of scrollByDistance calls). */
    _loadOlderPaneBars(pane) {
      if (!pane || !pane.chart || pane._noMoreOlder) return Promise.resolve(false);
      if (pane._olderPromise) return pane._olderPromise;
      pane._olderPromise = this._fetchOlderPage(pane)
        .finally(() => { pane._olderPromise = null; });
      return pane._olderPromise;
    },

    async _fetchOlderPage(pane) {
      const R = window.Replay;
      const inReplay = !!(R && R.active && pane._replayBaseBars);
      const cur = inReplay ? pane._replayBaseBars : pane.chart.getDataList();
      if (!cur || !cur.length) return false;
      if (cur.length >= PANE_MAX_BARS) { pane._noMoreOlder = true; return false; }
      const firstTs = cur[0].timestamp;
      const tf = pane.tf;
      try {
        const page = await window.App.fetchOHLCV(tf, { before: firstTs, limit: PANE_PAGE });
        if (!this.panes.includes(pane) || pane.tf !== tf || !pane.chart) return false;
        const older = (page || []).filter((b) => b.timestamp < firstTs);
        if (!older.length) {
          pane._noMoreOlder = true;
          if (!inReplay) { try { pane.chart.applyMoreData([], false); } catch (e) {} }
          return false;
        }
        if (inReplay) {
          pane._replayBaseBars = older.concat(pane._replayBaseBars);
          if (pane._replayDisplayBars) pane._replayDisplayBars = older.concat(pane._replayDisplayBars);
          try { pane.chart.applyNewData(pane._replayDisplayBars || [], false); } catch (e) {}
        } else {
          // Prepend (Forward) keeps the user's visible range in place.
          try { pane.chart.applyMoreData(older, older.length >= PANE_PAGE); } catch (e) {}
        }
        return true;
      } catch (e) {
        console.warn('[pane_manager] older-bars fetch failed', tf, e);
        return false;
      }
    },

    /** Page older bars into `pane` until it covers `ts` (bounded by
     *  PANE_MAX_PAGES / PANE_MAX_BARS), then re-run the time sync from the
     *  main chart so the pane lands on the moment it was asked for. Only
     *  re-syncs when at least one page actually landed — a no-progress
     *  pass must never loop back into another sync → cover request. */
    async _ensurePaneCovers(pane, ts) {
      if (!pane || pane._coverJob) return;
      pane._coverJob = true;
      let added = 0;
      try {
        for (let i = 0; i < PANE_MAX_PAGES; i++) {
          const R = window.Replay;
          const bars = (R && R.active && pane._replayBaseBars) ? pane._replayBaseBars : (pane.chart ? pane.chart.getDataList() : []);
          if (!bars.length || bars[0].timestamp <= ts) break;
          if (!(await this._loadOlderPaneBars(pane))) break;
          added++;
        }
      } finally {
        pane._coverJob = false;
      }
      if (added && this.syncTime && this.active && window.App && window.App.chart) this._syncTimeFrom(window.App.chart);
    },

    /** A pane panned to its left edge by hand asks for older history
     *  (KLineChart's loadMore), like the main chart's own lazy load. */
    _wirePaneLoadMore(pane) {
      if (!pane.chart || !pane.chart.loadMore) return;
      pane.chart.loadMore(() => { this._loadOlderPaneBars(pane); });
    },

    /** Nudge every live chart instance (main + extra panes) to
     *  re-measure its container. KLineChart caches canvas dimensions
     *  at init/last-resize time and does not auto-follow CSS grid
     *  reflows (layout switch, add/remove pane, window resize) —
     *  same trap the mini-chart panel already works around. */
    _resizeAll() {
      requestAnimationFrame(() => {
        if (window.App && window.App.chart) {
          const main = window.App.chart;
          const anchor = this._captureMainAnchor(main);
          try { main.resize(); } catch (e) {}
          this._restoreMainAnchor(main, anchor);
        }
        for (const p of this.panes) {
          if (p.chart) { try { p.chart.resize(); } catch (e) {} }
        }
        this._layoutResizeHandles();
        this._updateSimTicketOffset();
      });
    },

    /** KLineChart keeps the RIGHT edge fixed when a chart is resized. In
     *  replay the right side of the main chart is the empty placeholder
     *  zone, so narrowing #chart for multi-pane mode (or a layout switch /
     *  divider drag) pushed the newest real bars off the LEFT edge and the
     *  user had to drag them back. Anchor on the newest real bar instead:
     *  _captureMainAnchor records where it sits as a fraction of the width
     *  (before chart.resize(), so it's still in the OLD pixel space) and
     *  _restoreMainAnchor scrolls it back to the same fraction of the new
     *  width. Only when that bar was on screen — a user who scrolled away
     *  into history keeps KLineChart's own behaviour. */
    _captureMainAnchor(chart) {
      try {
        const data = chart.getDataList ? chart.getDataList() : [];
        let bar = null;
        for (let i = data.length - 1; i >= 0; i--) {
          if (data[i] && !data[i]._placeholder) { bar = data[i]; break; }
        }
        const size = chart.getSize && chart.getSize('candle_pane', 'main');
        if (!bar || !size || !(size.width > 0)) return null;
        const px = chart.convertToPixel({ timestamp: bar.timestamp, value: bar.close }, { paneId: 'candle_pane' });
        if (!px || !Number.isFinite(px.x) || px.x < 0 || px.x > size.width) return null;
        return { timestamp: bar.timestamp, value: bar.close, frac: px.x / size.width };
      } catch (e) { return null; }
    },
    _restoreMainAnchor(chart, anchor) {
      if (!anchor) return;
      try {
        const size = chart.getSize && chart.getSize('candle_pane', 'main');
        if (!size || !(size.width > 0)) return;
        const px = chart.convertToPixel({ timestamp: anchor.timestamp, value: anchor.value }, { paneId: 'candle_pane' });
        if (!px || !Number.isFinite(px.x)) return;
        const delta = anchor.frac * size.width - px.x;   // +delta shifts bars right
        if (Math.abs(delta) >= 1) chart.scrollByDistance(delta, 0);
      } catch (e) { /* ignore */ }
    },

    /** The order-entry ticket UI (sim_panel.js's TP/SL drag-out
     *  buttons, ticket pills, pending-order tickets) is main-chart-only
     *  and positions itself with `right: Npx` against #chart-area's
     *  full width — correct only when #chart (pane 0) fills #chart-area
     *  alone. In multi-pane mode pane 0 is narrower than #chart-area
     *  (other panes sit to its right), so those elements would hug the
     *  MULTI-PANE AREA's right edge instead of pane 0's — floating over
     *  a different pane's chart, or off in blank space, rather than
     *  over the main chart where the drag actually operates.
     *
     *  Sets --sim-pane-offset (read by .sim-ticket / .sim-pending-ticket
     *  / .sim-rail-line / .sim-rail-dot's `right: calc(Npx + var(...))`
     *  in style.css) to the width of whatever sits to the right of pane
     *  0 inside #chart-area, and --sim-pane-top-offset (read by a
     *  translateY on the three ticket containers themselves) to how
     *  far #chart's top sits below #chart-area's top — nonzero only
     *  because #pane-layout-bar occupies a row above the pane grid
     *  while multi-pane mode is on. Both are 0 in single-pane mode, so
     *  every affected rule resolves to its original static value,
     *  unchanged from before multi-pane mode existed. */
    _updateSimTicketOffset() {
      const chartArea = document.getElementById('chart-area');
      const chartEl = document.getElementById('chart');
      if (!chartArea || !chartEl) return;
      let rightOffset = 0, topOffset = 0;
      if (this.active) {
        const car = chartArea.getBoundingClientRect();
        const cer = chartEl.getBoundingClientRect();
        rightOffset = Math.max(0, car.right - cer.right);
        topOffset = Math.max(0, cer.top - car.top);
      }
      chartArea.style.setProperty('--sim-pane-offset', `${rightOffset}px`);
      chartArea.style.setProperty('--sim-pane-top-offset', `${topOffset}px`);
    },

    toggle() { this.setActive(!this.active); },

    setActive(on) {
      if (this.active === on) return;
      this.active = on;
      this._closeTfManager();
      const area = document.getElementById('chart-area');
      const bar = document.getElementById('pane-layout-bar');
      const row = document.getElementById('pane-row');
      const toggleBtn = document.getElementById('btn-multipane');
      if (area) area.classList.toggle('multipane', on);
      if (bar) bar.hidden = !on;
      if (toggleBtn) toggleBtn.classList.toggle('active', on);

      if (on) {
        if (!this.panes.length) this._seedDefaultPanes();
        if (row) row.setAttribute('data-layout', this.layout);
        this._renderCells();
      } else if (row) {
        row.setAttribute('data-layout', 'single');
        this._disposeAllCharts();
      }
      this._resizeAll();
      this._autoAlignReplaySubTf();
    },

    /** Keep replay.js's sub-tick TF matched to whatever panes are open
     *  NOW, so a fill's recorded time stays precise for the finest one
     *  (see replay.js's _autoPickSubTf doc comment for the actual rule
     *  — this was the "1min pane shows the wrong K-bar because sub-tick
     *  was left coarser than it" bug class). Call after any pane
     *  mutation; no-ops instantly when replay isn't active. */
    _autoAlignReplaySubTf() {
      if (window.Replay && window.Replay.autoAlignSubTf) {
        try { window.Replay.autoAlignSubTf(); } catch (e) {}
      }
    },

    setLayout(name) {
      if (!LAYOUT_SLOTS[name] || this.layout === name) return;
      this.layout = name;
      this._updateLayoutButtons();
      const slots = LAYOUT_SLOTS[name] - 1; // extra-pane slots (pane 0 is #chart)
      if (this.panes.length > slots) {
        for (const p of this.panes.slice(slots)) this._disposePane(p);
        this.panes = this.panes.slice(0, slots);
      }
      const row = document.getElementById('pane-row');
      if (row) {
        row.setAttribute('data-layout', this.layout);
        // A different arrangement has a different track count/shape (3
        // column tracks for cols3 vs 2 for mainstack/quad, etc.) — a
        // leftover pixel-based override from dragging a divider in the
        // OLD arrangement would misapply. Reset to the CSS defaults
        // (equal fr shares) on every switch.
        row.style.gridTemplateColumns = '';
        row.style.gridTemplateRows = '';
      }
      if (this.active) this._renderCells();
    },

    addPane() {
      const slots = LAYOUT_SLOTS[this.layout] - 1;
      if (this.panes.length >= slots) return;
      const pool = SAVED_TFS.length ? SAVED_TFS : DEFAULT_SAVED_TFS; // pool can be emptied via the manage popover
      const used = new Set([window.App && window.App.currentTF, ...this.panes.map((p) => p.tf)]);
      const tf = pool.find((t) => !used.has(t)) || pool[this.panes.length % pool.length];
      this.panes.push({ id: this._nextId++, tf, chart: null, containerId: null });
      this._renderCells();
      this._autoAlignReplaySubTf();
    },

    removePane(id) {
      const idx = this.panes.findIndex((p) => p.id === id);
      if (idx === -1) return;
      const [p] = this.panes.splice(idx, 1);
      this._disposePane(p);
      this._renderCells();
      this._autoAlignReplaySubTf();
    },

    setPaneTf(id, tf) {
      const p = this.panes.find((x) => x.id === id);
      if (!p || p.tf === tf) return;
      p.tf = tf;
      this._mirrorIndicators(p);   // per-TF indicator settings (see PANE_IND_KEY)
      this._loadPaneData(p);
      this._renderCells(); // refresh the TF button active state
      this._autoAlignReplaySubTf();
    },

    _seedDefaultPanes() {
      const pool = SAVED_TFS.length ? SAVED_TFS : DEFAULT_SAVED_TFS;
      const mainTf = (window.App && window.App.currentTF) || '15';
      const seeds = pool.filter((t) => t !== mainTf).slice(0, LAYOUT_SLOTS[this.layout] - 1);
      this.panes = seeds.map((tf) => ({ id: this._nextId++, tf, chart: null, containerId: null }));
    },

    _updateLayoutButtons() {
      document.querySelectorAll('.pane-layout-opt').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-layout') === this.layout);
      });
      const addBtn = document.getElementById('pane-add-btn');
      if (addBtn) addBtn.disabled = this.panes.length >= (LAYOUT_SLOTS[this.layout] - 1);
    },

    /** Rebuild #pane-row's extra-pane cells to match `panes` + current
     *  layout's slot count. Reuses existing chart instances/containers
     *  when a pane is merely repositioned by a layout switch — only
     *  creates/destroys DOM+chart for panes that were actually added
     *  or removed, so switching arrangement doesn't refetch data. */
    _renderCells() {
      const row = document.getElementById('pane-row');
      if (!row) return;
      // Every _renderCells() rebuilds pane-cell-head DOM from scratch,
      // orphaning any open manage-popover's anchor button. Close it here;
      // the checkbox handler explicitly reopens it right after calling
      // _renderCells so picking multiple TFs in a row doesn't feel like
      // the popover is closing on every click.
      this._closeTfManager();
      const slots = LAYOUT_SLOTS[this.layout] - 1;

      // Drop stale cell elements (panes removed, or slots shrunk).
      const wantIds = new Set(this.panes.slice(0, slots).map((p) => p.id));
      row.querySelectorAll('.pane-cell[data-pane-id]').forEach((el) => {
        const id = Number(el.getAttribute('data-pane-id'));
        if (!wantIds.has(id)) el.remove();
      });
      row.querySelectorAll('.pane-cell-empty').forEach((el) => el.remove());

      for (let i = 0; i < slots; i++) {
        const pane = this.panes[i];
        if (pane) {
          let cell = row.querySelector(`.pane-cell[data-pane-id="${pane.id}"]`);
          if (!cell) {
            cell = this._buildCell(pane);
            row.appendChild(cell);
          }
          this._refreshCellHead(cell, pane);
          if (!pane.chart) this._initPaneChart(pane, cell.querySelector('.pane-cell-body'));
        } else {
          const empty = document.createElement('div');
          empty.className = 'pane-cell-empty';
          empty.textContent = (window.I18n ? window.I18n.t('panes.emptySlot') : '+ 加入頻率面板');
          empty.addEventListener('click', () => this.addPane());
          row.appendChild(empty);
        }
      }
      this._updateLayoutButtons();
      this._resizeAll();
      this._layoutResizeHandles();
    },

    /** (Re)build the draggable divider handles between panes for the
     *  current layout. Purely a visual/interaction overlay — positioned
     *  via getBoundingClientRect() after the grid has laid out, NOT
     *  participating in the grid itself, so this never has to touch
     *  _renderCells()'s DOM-order/grid-placement logic. Cheap to rebuild
     *  from scratch on every call (a handful of small absolutely-
     *  positioned divs). No-op outside multi-pane mode. */
    _layoutResizeHandles() {
      const row = document.getElementById('pane-row');
      if (!row) return;
      row.querySelectorAll('.pane-resize-handle').forEach((el) => el.remove());
      if (!this.active || this.layout === 'single') return;

      const cells = Array.from(row.children).filter((el) =>
        el.id === 'chart' || el.classList.contains('pane-cell') || el.classList.contains('pane-cell-empty'));
      if (cells.length < 2) return;
      const rowRect = row.getBoundingClientRect();

      if (this.layout === 'cols3') {
        // N cells left-to-right — one vertical divider between each pair.
        for (let i = 0; i < cells.length - 1; i++) {
          this._addColHandle(row, rowRect, i, cells.length, cells[i].getBoundingClientRect(), cells[i + 1].getBoundingClientRect());
        }
      } else if (this.layout === 'mainstack') {
        // cells[0] = main (spans full height), cells[1]/[2] = stacked side cells.
        const r0 = cells[0].getBoundingClientRect();
        const r1 = cells[1].getBoundingClientRect();
        this._addColHandle(row, rowRect, 0, 2, r0, r1);
        if (cells.length >= 3) {
          const r2 = cells[2].getBoundingClientRect();
          // Only spans the side column's width, not the full row.
          this._addRowHandle(row, rowRect, 0, 2, r1, r2, r1.left - rowRect.left, r1.right - rowRect.left);
        }
      } else if (this.layout === 'quad') {
        // 2x2 auto-flow: cells[0]=TL, [1]=TR, [2]=BL, [3]=BR. Column
        // boundary x is the same for both rows (one grid-template-columns
        // for the whole grid); row boundary y is the same for both cols.
        const rTL = cells[0].getBoundingClientRect();
        const rTR = cells[1].getBoundingClientRect();
        this._addColHandle(row, rowRect, 0, 2, rTL, rTR);
        if (cells.length >= 3) {
          const rBL = cells[2].getBoundingClientRect();
          this._addRowHandle(row, rowRect, 0, 2, rTL, rBL, 0, rowRect.width);
        }
      }
    },

    /** Vertical divider between column `colIndex` and `colIndex+1` (of
     *  `totalCols`), spanning the full row height. Dragging adjusts
     *  those two tracks of pane-row's grid-template-columns in lockstep
     *  (grow one, shrink the other by the same amount), clamped so
     *  neither track drops below MIN_PANE_PX. */
    _addColHandle(row, rowRect, colIndex, totalCols, rectA, rectB) {
      const HIT_W = 10;
      const x = (rectA.right + rectB.left) / 2 - rowRect.left;
      const handle = document.createElement('div');
      handle.className = 'pane-resize-handle col';
      handle.style.left = `${x - HIT_W / 2}px`;
      handle.style.top = '0';
      handle.style.width = `${HIT_W}px`;
      handle.style.height = `${rowRect.height}px`;
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this._dragTrack(row, 'gridTemplateColumns', colIndex, totalCols, e.clientX, (ev) => ev.clientX, handle);
      });
      row.appendChild(handle);
    },

    /** Horizontal divider between row `rowIndex` and `rowIndex+1` (of
     *  `totalRows`), spanning from `spanLeftPx` to `spanRightPx` (row-
     *  relative px — mainstack's divider only covers the side column,
     *  quad's covers the full width). */
    _addRowHandle(row, rowRect, rowIndex, totalRows, rectA, rectB, spanLeftPx, spanRightPx) {
      const HIT_H = 10;
      const y = (rectA.bottom + rectB.top) / 2 - rowRect.top;
      const handle = document.createElement('div');
      handle.className = 'pane-resize-handle row';
      handle.style.top = `${y - HIT_H / 2}px`;
      handle.style.left = `${spanLeftPx}px`;
      handle.style.height = `${HIT_H}px`;
      handle.style.width = `${spanRightPx - spanLeftPx}px`;
      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        this._dragTrack(row, 'gridTemplateRows', rowIndex, totalRows, e.clientY, (ev) => ev.clientY, handle);
      });
      row.appendChild(handle);
    },

    /** Shared drag loop for both column and row dividers. Reads the
     *  CURRENT resolved track sizes via getComputedStyle (grid always
     *  reports resolved px there, whether the template came from the
     *  default CSS `fr` rule or a previous drag's inline px override —
     *  so this works identically on the very first drag and every one
     *  after), adjusts the two tracks adjacent to `trackIndex` by the
     *  mouse delta (clamped so neither goes below MIN_PANE_PX), and
     *  writes the full track list back as an explicit px string. */
    _dragTrack(row, cssProp, trackIndex, totalTracks, startPos, getPos, handleEl) {
      const MIN_PANE_PX = 120;
      const cs = getComputedStyle(row);
      const tracks = cs[cssProp].split(' ').map((v) => parseFloat(v));
      if (tracks.length !== totalTracks || tracks.some((v) => !Number.isFinite(v))) return;
      handleEl.classList.add('dragging');
      document.body.classList.add('pane-resizing');
      const prevCursor = document.body.style.cursor;
      document.body.style.cursor = cssProp === 'gridTemplateRows' ? 'row-resize' : 'col-resize';

      const onMove = (e) => {
        const delta = getPos(e) - startPos;
        const a0 = tracks[trackIndex], b0 = tracks[trackIndex + 1];
        const clamped = Math.max(MIN_PANE_PX - a0, Math.min(b0 - MIN_PANE_PX, delta));
        const next = tracks.slice();
        next[trackIndex] = a0 + clamped;
        next[trackIndex + 1] = b0 - clamped;
        row.style[cssProp] = next.map((v) => `${v}px`).join(' ');
      };
      const onUp = () => {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        handleEl.classList.remove('dragging');
        document.body.classList.remove('pane-resizing');
        document.body.style.cursor = prevCursor;
        this._resizeAll(); // KLineChart canvases need an explicit nudge — see _resizeAll's own comment
        this._layoutResizeHandles(); // handle positions follow the new track sizes
      };
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    },

    _buildCell(pane) {
      const cell = document.createElement('div');
      cell.className = 'pane-cell';
      cell.setAttribute('data-pane-id', String(pane.id));
      cell.addEventListener('mouseenter', () => { this._hoveredPaneId = pane.id; });
      const head = document.createElement('div');
      head.className = 'pane-cell-head';
      cell.appendChild(head);
      const body = document.createElement('div');
      body.className = 'pane-cell-body';
      const containerId = `pane-chart-${pane.id}`;
      body.id = containerId;
      pane.containerId = containerId;
      cell.appendChild(body);
      return cell;
    },

    _refreshCellHead(cell, pane) {
      const head = cell.querySelector('.pane-cell-head');
      if (!head) return;
      const fmt = (tf) => ((window.App && window.App.formatTfDisplay) ? window.App.formatTfDisplay(tf) : tf);

      // Current-TF button — always shows the pane's actual TF (even if
      // it's not one of the saved pills below) and is the entry point
      // into the SAME digit-buffer popup the main chart's own TF button
      // uses (app.js openTfPopupForPane/TfInput/tfCommit), so typing a
      // frequency here behaves identically to the main chart.
      const currentBtn = document.createElement('button');
      currentBtn.type = 'button';
      currentBtn.className = 'pane-tf-current';
      currentBtn.textContent = fmt(pane.tf);
      currentBtn.title = (window.I18n ? window.I18n.t('panes.currentTfTooltip') : '輸入頻率');
      currentBtn.addEventListener('click', () => {
        if (window.App && window.App.openTfPopupForPane) window.App.openTfPopupForPane(pane.id);
      });

      // Saved-frequency quick-pick pills — ONE shared, user-curated set
      // across every pane (manage popover below), one click to switch,
      // no popup needed.
      const tfSelect = document.createElement('div');
      tfSelect.className = 'pane-tf-select';
      for (const tf of SAVED_TFS) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = fmt(tf);
        if (tf === pane.tf) btn.classList.add('active');
        btn.addEventListener('click', () => this.setPaneTf(pane.id, tf));
        tfSelect.appendChild(btn);
      }

      const manageBtn = document.createElement('button');
      manageBtn.type = 'button';
      manageBtn.className = 'pane-tf-manage';
      manageBtn.title = (window.I18n ? window.I18n.t('panes.manageTfTooltip') : '管理常用頻率');
      manageBtn.textContent = '☰';
      manageBtn.addEventListener('click', () => this._toggleTfManager(pane, manageBtn));

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'pane-cell-remove';
      removeBtn.textContent = '✕';
      removeBtn.title = (window.I18n ? window.I18n.t('panes.removePaneTooltip') : '移除面板');
      removeBtn.addEventListener('click', () => this.removePane(pane.id));

      head.innerHTML = '';
      head.appendChild(currentBtn);
      head.appendChild(tfSelect);
      head.appendChild(manageBtn);
      head.appendChild(removeBtn);
    },

    /** Popover (object-tree-style checklist) to edit which frequencies
     *  show up as a pane's quick-pick pills. Body-appended + fixed-
     *  positioned against the trigger button, same convention as this
     *  codebase's other floating popovers (e.g. .color-popover) so it
     *  isn't clipped by .pane-cell's overflow:hidden. */
    _closeTfManager() {
      const existing = document.getElementById('pane-tf-manager-popover');
      if (existing) existing.remove();
      if (this._tfManagerDismiss) {
        document.removeEventListener('mousedown', this._tfManagerDismiss, true);
        this._tfManagerDismiss = null;
      }
    },

    _toggleTfManager(pane, anchorEl) {
      const existing = document.getElementById('pane-tf-manager-popover');
      const wasForThisPane = existing && Number(existing.getAttribute('data-pane-id')) === pane.id;
      this._closeTfManager();
      if (wasForThisPane) return; // second click on the same pane's ☰ = close
      this._buildTfManager(pane, anchorEl);
    },

    _buildTfManager(pane, anchorEl) {
      const pop = document.createElement('div');
      pop.id = 'pane-tf-manager-popover';
      pop.className = 'pane-tf-manager-popover';
      pop.setAttribute('data-pane-id', String(pane.id));

      const title = document.createElement('div');
      title.className = 'pane-tf-manager-title';
      title.textContent = (window.I18n ? window.I18n.t('panes.manageTfTitle') : '常用頻率');
      pop.appendChild(title);

      for (const group of TF_CATALOG_GROUPS) {
        const label = document.createElement('div');
        label.className = 'obj-tree-group-label';
        label.textContent = (window.I18n ? window.I18n.t(group.label) : group.label);
        pop.appendChild(label);
        for (const tf of group.tfs) {
          const row = document.createElement('label');
          row.className = 'pane-tf-manager-row';
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = SAVED_TFS.includes(tf);
          cb.addEventListener('change', () => {
            if (cb.checked) {
              if (!SAVED_TFS.includes(tf)) SAVED_TFS.push(tf);
            } else {
              const i = SAVED_TFS.indexOf(tf);
              if (i !== -1) SAVED_TFS.splice(i, 1);
            }
            _persistSavedTfs();
            this._renderCells();
            // _renderCells rebuilds the head (and this popover's anchor
            // button) from scratch — rebuild (not toggle) so the
            // checklist stays open across multiple picks instead of
            // closing after every click.
            this._closeTfManager();
            const cell = document.querySelector(`.pane-cell[data-pane-id="${pane.id}"]`);
            const btn = cell && cell.querySelector('.pane-tf-manage');
            if (btn) this._buildTfManager(pane, btn);
          });
          const span = document.createElement('span');
          span.textContent = (window.App && window.App.formatTfDisplay) ? window.App.formatTfDisplay(tf) : tf;
          row.appendChild(cb);
          row.appendChild(span);
          pop.appendChild(row);
        }
      }

      document.body.appendChild(pop);
      const r = anchorEl.getBoundingClientRect();
      const popW = pop.offsetWidth || 160;
      pop.style.top = `${r.bottom + 4}px`;
      pop.style.left = `${Math.min(r.left, window.innerWidth - popW - 8)}px`;

      this._tfManagerDismiss = (e) => {
        if (pop.contains(e.target) || e.target === anchorEl) return;
        this._closeTfManager();
      };
      document.addEventListener('mousedown', this._tfManagerDismiss, true);
    },

    _initPaneChart(pane, bodyEl) {
      if (!bodyEl || !window.App || !window.App.initChart) return;
      const chart = window.App.initChart(pane.containerId);
      pane.chart = chart;
      this._wireTimeSync(chart);
      this._wirePaneLoadMore(pane);
      if (window.App.chart) this._wireTimeSync(window.App.chart);
      pane._drawMirror = null;   // a fresh chart instance has none of the old copies
      pane.indicators = [];      // …and none of the old indicator instances either
      pane._drawMirrorSig = null;
      // Drawing tools work on this pane too (drawing.js promotes a shape
      // finished here to the main chart and mirrors it back to every pane).
      const D = window.Drawing;
      if (D && D.attachDrawContainer) D.attachDrawContainer(bodyEl);
      else if (D) (D._pendingDrawContainers || (D._pendingDrawContainers = [])).push(bodyEl);
      this._mirrorIndicators(pane);
      this._loadPaneData(pane);
    },

    /** Keep a pane's indicators in step with the main chart's active set
     *  (break_marker / supply_demand_zones / bos_choch / span_structure /
     *  swing_pivot / n_wave — whatever the topbar's Indicators library has
     *  on). Diff-based, keyed by the main instance id: adds what's new,
     *  removes what's gone, re-applies params / visibility that changed.
     *  Add / remove always follow the main chart; visibility / params
     *  follow it only until this pane has its own (PANE_IND_KEY).
     *  Runs at pane creation and on every IndicatorManager change
     *  (_syncAllPaneIndicators), so adding or editing an indicator on the
     *  main chart shows up on every open pane right away. Each pane
     *  computes on its OWN bars, i.e. the structure of its own timeframe.
     *
     *  `__pane_instance: true` tells the indicator's calc() (bos_choch.js,
     *  supply_demand_zones.js, span_structure.js, break_marker.js) to skip
     *  writing into its module-level "results by paneId" cache — every
     *  chart instance defaults to the same KLineChart paneId, so a pane's
     *  own recalc would otherwise clobber the main chart's cached result
     *  out from under event_log.js's getEventsForChart/getZonesForChart.
     *  It rides on every applyParams too (params replace extendData), so a
     *  hide / settings change on the pane keeps the flag. */
    _mirrorIndicators(pane) {
      if (!pane.chart || !window.IndicatorManager) return;
      const registry = window.IndicatorManager.getRegistry();
      const active = window.IndicatorManager.getActive();
      const have = new Map((pane.indicators || []).filter((x) => x && x.id).map((x) => [x.id, x]));
      const next = [];
      for (const inst of active) {
        const entry = registry[inst.type];
        if (!entry || !entry.add) continue;
        // This pane's own setting for the indicator, else the main chart's.
        const own = _paneIndOverrides[`${pane.tf}|${inst.id}`];
        const wantParams = (own && own.params) ? own.params : inst.params;
        const wantVisible = own && typeof own.visible === 'boolean' ? own.visible : inst.visible !== false;
        const params = { ...wantParams, __pane_instance: true };
        const sig = JSON.stringify([wantParams, wantVisible]);
        const cur = have.get(inst.id);
        have.delete(inst.id);
        const rec = { id: inst.id, type: inst.type, params: { ...wantParams }, visible: wantVisible, custom: !!own, sig };
        try {
          if (!cur) {
            rec.klineId = entry.add(pane.chart, params, inst.id);
            if (!wantVisible && entry.applyParams) entry.applyParams(pane.chart, rec.klineId, params, false);
          } else {
            rec.klineId = cur.klineId;
            if (cur.sig !== sig && entry.applyParams) entry.applyParams(pane.chart, cur.klineId, params, wantVisible);
          }
          next.push(rec);
        } catch (e) {
          console.warn('[pane_manager] failed to mirror indicator', inst.type, e);
          if (cur) next.push(cur);
        }
      }
      // Removed on the main chart → remove from this pane too, and forget
      // its per-pane settings (an instance id like swing_pivot_1 is reused
      // by the next indicator of that type, which must start fresh).
      for (const gone of have.values()) {
        const entry = registry[gone.type];
        try { if (entry && entry.remove) entry.remove(pane.chart, gone.klineId); } catch (e) {}
        for (const k of Object.keys(_paneIndOverrides)) {
          if (k.endsWith(`|${gone.id}`)) delete _paneIndOverrides[k];
        }
        _savePaneIndOverrides();
      }
      pane.indicators = next;
      this._renderPaneLegend(pane);
    },

    /** The pane's own indicator legend (name + eye / gear / trash), built
     *  from the main legend's row so it looks and behaves the same — except
     *  eye / gear act on THIS pane only; trash removes everywhere. */
    _renderPaneLegend(pane) {
      const body = pane.containerId && document.getElementById(pane.containerId);
      const IM = window.IndicatorManager;
      if (!body || !IM || !IM.buildLegendRow) return;
      let el = body.querySelector(':scope > .pane-ind-legend');
      if (!el) {
        el = document.createElement('div');
        el.className = 'indicator-legend pane-ind-legend';
        body.appendChild(el);
      }
      el.innerHTML = '';
      const list = pane.indicators || [];
      el.classList.toggle('empty', !list.length);
      const t = window.I18n && window.I18n.t;
      const customTip = (t && t('panes.indCustomTooltip')) || '此圖使用自己的設定';
      for (const x of list) {
        const row = IM.buildLegendRow({ id: x.id, type: x.type, params: x.params, visible: x.visible }, {
          toggle:   () => this._setPaneIndicator(pane, x.id, { visible: !x.visible }),
          settings: () => this._openPaneIndicatorSettings(pane, x.id),
          remove:   () => IM.removeIndicator(x.id),
        });
        if (x.custom) {
          row.classList.add('pane-ind-custom');
          row.title = customTip;
        }
        el.appendChild(row);
      }
    },

    /** Change one indicator on ONE pane (visibility and/or params) and
     *  remember it for this pane's timeframe. */
    _setPaneIndicator(pane, id, patch) {
      const x = (pane.indicators || []).find((r) => r.id === id);
      if (!x) return;
      _paneIndOverrides[`${pane.tf}|${id}`] = {
        params: patch.params ? { ...patch.params } : { ...x.params },
        visible: typeof patch.visible === 'boolean' ? patch.visible : x.visible,
      };
      _savePaneIndOverrides();
      this._mirrorIndicators(pane);
    },

    /** Open the shared indicator settings dialog for ONE pane's copy. */
    _openPaneIndicatorSettings(pane, id) {
      const IM = window.IndicatorManager;
      const x = (pane.indicators || []).find((r) => r.id === id);
      const entry = IM && IM.getRegistry()[x && x.type];
      if (!x || !entry || !window.IndicatorSettings) return;
      const key = `${pane.tf}|${id}`;
      const had = _paneIndOverrides[key] ? { ..._paneIndOverrides[key] } : null;
      window.IndicatorSettings.open(
        { id: x.id, type: x.type, params: { ...x.params }, visible: x.visible },
        entry,
        (newParams) => this._setPaneIndicator(pane, id, { params: newParams }),
        () => {
          // Cancel: back to exactly what the pane had before opening —
          // including "no own settings yet" (keeps following the main chart).
          if (had) _paneIndOverrides[key] = had; else delete _paneIndOverrides[key];
          _savePaneIndOverrides();
          this._mirrorIndicators(pane);
        },
      );
    },

    /** IndicatorManager.onChange → bring every open pane in line. */
    _syncAllPaneIndicators() {
      if (!this.active) return;
      for (const pane of this.panes) if (pane.chart) this._mirrorIndicators(pane);
    },

    async _loadPaneData(pane) {
      if (!pane.chart || !window.App || !window.App.fetchOHLCV) return;
      pane._noMoreOlder = false;   // new TF / fresh window — history paging starts over
      // Replay owns pane data once a cursor is picked — route there
      // instead (covers pane creation and TF switches that happen
      // mid-replay) so a plain live fetch never overwrites a
      // replay-synced pane with data that leaks past the cursor.
      // Replay.active alone isn't enough: entering replay shows a
      // "select start point" picker BEFORE any cursor exists, and the
      // main chart itself just shows the full live series during that
      // window (enterReplay's own initial applyNewData) — mirror that
      // here rather than routing to _syncPaneReplay, whose cursorTs
      // guard would leave a freshly (re)created pane blank until the
      // user finishes picking.
      const R = window.Replay;
      if (R && R.active && Number.isFinite(R.cursorTimestamp)) {
        pane._replayBaseBars = null; // TF changed → old window is for the wrong TF
        await this._syncPaneReplay(pane, R.cursorTimestamp);
        this._syncSimOverlays();
        return;
      }
      try {
        const bars = await window.App.fetchOHLCV(pane.tf, { limit: PANE_PAGE });
        // The pane may have been removed (or its TF changed again)
        // while this fetch was in flight — bail rather than apply
        // stale data to a live instance.
        if (!this.panes.includes(pane)) return;
        // `more` = a full page came back, so older history may exist —
        // lets KLineChart call the pane's loadMore when panned to its left
        // edge (_wirePaneLoadMore). Replay windows keep `false`: their data
        // is re-applied every update, and paging there is sync-driven.
        pane.chart.applyNewData(bars, bars.length >= PANE_PAGE);
        this._syncSimOverlays();
      } catch (e) {
        console.warn('[pane_manager] failed to load pane data', pane.tf, e);
      }
    },

    /** Trade markers + TP/SL bands/lines (sim_overlays.js) react to
     *  engine state changes on their own, but a pane getting its FIRST
     *  batch of bars (creation, TF switch, replay reseed) isn't an
     *  engine change — nudge a sync so an already-open position's
     *  bands appear immediately instead of waiting for the next
     *  unrelated trade action. */
    _syncSimOverlays() {
      // A pane that just got (new) bars lands on its own latest bar -
      // with 同步時間 on, line it up with the main chart instead.
      if (this.syncTime && this.active && window.App && window.App.chart && !this._syncingTime) {
        this._syncTimeFrom(window.App.chart);
      }
      if (window.SimOverlays && window.SimOverlays.sync) {
        try { window.SimOverlays.sync(); } catch (e) {}
      }
      // Same beat for the user's drawings: a pane's first bars (or a TF
      // switch / replay reseed) need the main chart's drawings mirrored on
      // — drawing.js skips unchanged copies, so this is cheap per tick.
      if (window.Drawing && window.Drawing.syncPaneOverlays) {
        try { window.Drawing.syncPaneOverlays(); } catch (e) {}
      }
    },

    // ---------- Replay sync ----------
    // See the module doc comment at the top of this file for the "live
    // forming bar when the pane's TF is >= the tick granularity, complete-
    // bars-only fallback otherwise" design.

    /** Called from replay.js's updateStatus() on every cursor-mutating
     *  path (tick, stepBack, TF-switch mid-replay, re-pick, enter/exit).
     *  Fire-and-forget from there; safe to call at any cadence. Owns
     *  seeding (_replayBaseBars) for every pane and the FULL display
     *  refresh for fallback-strategy panes; live-strategy panes are
     *  seeded here too but subsequently owned by onReplaySubTick. */
    onReplayStatusUpdate() {
      const R = window.Replay;
      if (!R) return;
      if (!R.active) {
        if (this._inReplay) {
          this._inReplay = false;
          for (const p of this.panes) {
            p._replayBaseBars = null;
            p._replayDisplayBars = null;
            this._loadPaneData(p); // back to independent live data
          }
        }
        return;
      }
      this._inReplay = true;
      if (!Number.isFinite(R.cursorTimestamp)) return; // no cursor picked yet
      for (const p of this.panes) this._syncPaneReplay(p, R.cursorTimestamp);
    },

    /** Called from replay.js's tick() with the sub-bar it just consumed
     *  (before that tick's updateStatus() call). Live-aggregates that
     *  tick into every pane whose own TF is >= Replay.subTfMs — the
     *  common case, and the one that gets a real per-tick forming bar.
     *  Panes finer than the tick stream are skipped here (see
     *  onReplayStatusUpdate's fallback path instead). No-ops on any
     *  pane not yet seeded (_replayBaseBars null) — the very next
     *  updateStatus() call seeds it; this one sub-tick is simply missed
     *  for a pane added mid-tick, self-corrects from the next tick on. */
    onReplaySubTick(sub, defer) {
      const R = window.Replay;
      if (!R || !R.active || !sub) return;
      for (const pane of this.panes) {
        if (!pane.chart || !pane._replayBaseBars || !pane._replayBaseBars.length) continue;
        const paneTfMs = R.parseTfMs ? R.parseTfMs(pane.tf) : null;
        const isLive = Number.isFinite(paneTfMs) && Number.isFinite(R.subTfMs) && paneTfMs >= R.subTfMs;
        if (isLive) this._aggregatePaneTick(pane, sub, defer);
      }
    },

    /** Tick replay batches: onReplaySubTick(sub, true) only aggregates;
     *  this redraws each touched pane once per batch. */
    flushReplayTicks() {
      for (const pane of this.panes) {
        if (!pane._replayDirty) continue;
        pane._replayDirty = false;
        if (pane.chart && pane._replayDisplayBars) {
          try { pane.chart.applyNewData(pane._replayDisplayBars, false); } catch (e) {}
        }
      }
    },

    /** Mirrors replay.js tick()'s same-bar/new-bar aggregation (new bar:
     *  push a fresh one seeded from `sub`'s OHLC; same bar: extend
     *  high/low/close/volume), generalized to one pane's own TF via
     *  _findBarStart against that pane's REAL fetched bars (correct
     *  period boundaries without hand-rolled ET-alignment math). Renders
     *  through the public applyNewData — see the module doc comment for
     *  why that's the deliberate choice over tick()'s private-API path. */
    _aggregatePaneTick(pane, sub, defer) {
      const bars = pane._replayDisplayBars;
      if (!bars) return;
      const dispStart = _findBarStart(pane._replayBaseBars, sub.timestamp);
      if (dispStart == null) return;
      const curBar = bars[bars.length - 1];
      const isNewBar = !curBar || curBar.timestamp !== dispStart;
      if (isNewBar) {
        bars.push({
          timestamp: dispStart,
          open: sub.open, high: sub.high, low: sub.low,
          close: sub.close, volume: sub.volume,
        });
      } else {
        curBar.high = Math.max(curBar.high, sub.high);
        curBar.low = Math.min(curBar.low, sub.low);
        curBar.close = sub.close;
        curBar.volume = (curBar.volume || 0) + sub.volume;
      }
      if (defer) { pane._replayDirty = true; return; }
      try { pane.chart.applyNewData(bars, false); } catch (e) {}
    },

    /** Ensure one pane's _replayBaseBars window covers `cursorTs`
     *  (re-fetching — the only network call in the replay-sync path —
     *  when it doesn't: replay start, a big rewind/re-pick, or a TF
     *  switch mid-replay), then either reset its display to a fresh
     *  "complete bars so far" snapshot (on a fresh seed, so the next
     *  sub-tick starts a clean forming bar) or, for fallback-strategy
     *  panes only, re-snapshot on every call since they have no
     *  incremental forming-bar state to preserve. Live-strategy panes
     *  with an already-covered window are left untouched here —
     *  onReplaySubTick owns their display exclusively past the seed.
     *  Re-entrancy-guarded per pane so overlapping ticks during play()
     *  don't stack fetches. */
    async _syncPaneReplay(pane, cursorTs) {
      if (!pane.chart || !Number.isFinite(cursorTs) || pane._replaySyncing) return;
      const R = window.Replay;
      const bb = pane._replayBaseBars;
      const covered = bb && bb.length && cursorTs >= bb[0].timestamp && cursorTs <= bb[bb.length - 1].timestamp;
      const paneTfMs = R.parseTfMs ? R.parseTfMs(pane.tf) : null;
      const isLive = Number.isFinite(paneTfMs) && Number.isFinite(R.subTfMs) && paneTfMs >= R.subTfMs;
      if (!covered) {
        pane._replaySyncing = true;
        try {
          const limit = 2000;
          const tfMsForWindow = paneTfMs || 60000;
          // Anchor the fetch window's END ~half its length AHEAD of the
          // cursor (in pane-TF units) so the cursor sits mid-window —
          // gives headroom before the next re-fetch is needed as the
          // cursor keeps advancing. `end` is date-granularity server-side
          // (data_service.get_ohlcv does `df.index <= pd.Timestamp(end)`,
          // which is MIDNIGHT UTC of that date — i.e. the START of the
          // day, not the end). Truncating endTs straight to a date string
          // can therefore land BEFORE endTs's own time-of-day, and in the
          // worst case even before cursorTs itself. +1 day guarantees
          // midnight of the resulting date is always >= endTs (midnight
          // of any day plus 24h exceeds any time-of-day within that day).
          const endTs = cursorTs + Math.round(limit / 2) * tfMsForWindow;
          const endDate = new Date(endTs + 24 * 3600 * 1000).toISOString().slice(0, 10);
          const bars = await window.App.fetchOHLCV(pane.tf, { end: endDate, limit });
          if (!this.panes.includes(pane)) return; // pane removed mid-fetch
          pane._replayBaseBars = bars;
          pane._noMoreOlder = false;   // fresh window — history paging starts over
          // Fresh window → reset the forming-bar state so the next
          // sub-tick starts clean rather than extending a bar built
          // against the OLD (now-discarded) baseBars reference.
          pane._replayDisplayBars = _completeBarsUpTo(bars, cursorTs);
          try { pane.chart.applyNewData(pane._replayDisplayBars, false); } catch (e) {}
          this._syncSimOverlays();
        } catch (e) {
          console.warn('[pane_manager] replay seed fetch failed', pane.tf, e);
        } finally {
          pane._replaySyncing = false;
        }
        return;
      }
      if (!isLive) {
        pane._replayDisplayBars = _completeBarsUpTo(pane._replayBaseBars, cursorTs);
        try { pane.chart.applyNewData(pane._replayDisplayBars, false); } catch (e) {}
        // Re-sync AFTER this pane's own bars just advanced. SimController.
        // onReplayTick() already calls SimOverlays.sync() unconditionally
        // on every tick (sim_panel.js) — but that fires BEFORE this
        // function runs (replay.js's tick() → onReplayTick() happens,
        // THEN later updateStatus() → onReplayStatusUpdate() → here). For
        // a pane finer than Replay.subTfMs (not "live", no per-subtick
        // aggregation — see this file's module doc comment), that earlier
        // sync() read this pane's stale, one-tick-behind dataList: a fill
        // landing in the bar that only got appended just now would have
        // resolved to whatever bar WAS last present, i.e. an EARLIER bar
        // than the real one, and nothing re-evaluates it afterward — the
        // exact "1-min pane's exit triangle sits on 06:00 instead of the
        // real 06:11" symptom. Sync again now that the bar is actually here.
        this._syncSimOverlays();
      }
      // Live + already covered: nothing to do — onReplaySubTick owns it.
    },

    _disposePane(pane) {
      if (pane.chart && pane.containerId && window.klinecharts && window.klinecharts.dispose) {
        try { window.klinecharts.dispose(pane.containerId); } catch (e) {}
      }
      pane.chart = null;
      // Drop this pane's sim-overlay id maps (TP/SL bands, entry/BE
      // lines, trade arrows, duration line) — the chart instance they
      // pointed into is already gone, so leaving them would let a
      // future pane id collision (unlikely, _nextId only grows, but
      // cheap to guard) or a stale sync() pass reference dead overlays.
      if (window.SimOverlays && window.SimOverlays.dropPaneMaps) {
        window.SimOverlays.dropPaneMaps(pane.id);
      }
      const row = document.getElementById('pane-row');
      const cell = row && row.querySelector(`.pane-cell[data-pane-id="${pane.id}"]`);
      if (cell) cell.remove();
    },

    _disposeAllCharts() {
      for (const p of this.panes) {
        if (p.chart && p.containerId && window.klinecharts && window.klinecharts.dispose) {
          try { window.klinecharts.dispose(p.containerId); } catch (e) {}
        }
        p.chart = null;
        if (window.SimOverlays && window.SimOverlays.dropPaneMaps) {
          window.SimOverlays.dropPaneMaps(p.id);
        }
      }
      const row = document.getElementById('pane-row');
      if (row) row.querySelectorAll('.pane-cell, .pane-cell-empty').forEach((el) => el.remove());
    },
  };

  window.PaneManager = PaneManager;
  document.addEventListener('DOMContentLoaded', () => PaneManager.init());
})();
