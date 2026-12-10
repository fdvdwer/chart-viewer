/* ============================================================================
 * sessions.js — trading-session view per symbol (全盤 / 日盤 / 夜盤 / custom)
 *
 * The SAME symbol is shown filtered to one or more exchange-time ranges
 * ("08:45-13:45", "15:00-05:00", comma-separated; a range may wrap past
 * midnight). The server does the filtering (?session= on /api/ohlcv,
 * /api/replay_stream, /api/tick_coverage — data_service.parse_session), so
 * every TF / indicator / tick replay sees only that session.
 *
 * Because the symbol doesn't change, drawings, sim state and the saved
 * replay position stay shared. Switching mid-replay keeps the cursor time:
 * a night-session cursor seen in 日盤 sits after the day close (the day
 * session is "resting"); switching back restores the exact night position.
 *
 * Per-symbol definitions + current choice persist in localStorage.
 * ========================================================================== */
(function () {
  const LS_KEY = 'chart_viewer_sessions_v1';
  const t = (k, fb) => (window.I18n && window.I18n.t) ? window.I18n.t(k) : fb;
  const RANGE_RE = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/;

  /** Built-in session defs for a symbol. name:null → i18n label by id. */
  function _defaults(sym) {
    const full = { id: 'full', name: null, ranges: '' };
    if (/^(TXF|MXF|TMF)/i.test(sym || '')) {
      return [full,
        { id: 'day',   name: null, ranges: '08:45-13:45' },
        { id: 'night', name: null, ranges: '15:00-05:00' }];
    }
    return [full];
  }

  let _store = {};
  try { _store = JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch (e) { _store = {}; }
  function _persist() { try { localStorage.setItem(LS_KEY, JSON.stringify(_store)); } catch (e) {} }

  function _entry(sym) {
    const k = sym || '';
    if (!_store[k]) _store[k] = { current: 'full', defs: _defaults(k) };
    const e = _store[k];
    if (!Array.isArray(e.defs) || !e.defs.some(d => d.id === 'full')) e.defs = _defaults(k);
    if (!e.defs.some(d => d.id === e.current)) e.current = 'full';
    return e;
  }

  function normalizeRanges(text) {
    const parts = String(text || '').replace(/\s+/g, '').split(/[,，;；]/).filter(Boolean);
    const out = [];
    for (const p of parts) {
      const m = RANGE_RE.exec(p.replace(/[–—~～]/g, '-'));
      if (!m) return null;
      const [h1, m1, h2, m2] = m.slice(1).map(Number);
      if (h1 > 24 || h2 > 24 || m1 > 59 || m2 > 59) return null;
      const a = (h1 * 60 + m1) % 1440, b = (h2 * 60 + m2) % 1440;
      if (a === b) return null;
      const f = x => `${String(Math.floor(x / 60)).padStart(2, '0')}:${String(x % 60).padStart(2, '0')}`;
      out.push(`${f(a)}-${f(b)}`);
    }
    return out.join(',');
  }

  function label(def) {
    if (!def) return '';
    if (def.name) return def.name;
    return { full: t('session.full', '全盤'), day: t('session.day', '日盤'), night: t('session.night', '夜盤') }[def.id] || def.id;
  }
  function list(sym) { return _entry(sym || _sym()).defs.slice(); }
  function current(sym) {
    const e = _entry(sym || _sym());
    return e.defs.find(d => d.id === e.current) || e.defs[0];
  }
  /** Value for the ?session= query param ('' = full / no filter). */
  function param(sym) { const d = current(sym); return (d && d.ranges) || ''; }
  /** Append &session=… to a URLSearchParams when a filter is active. */
  function apply(params, sym) { const p = param(sym); if (p) params.set('session', p); return params; }
  function _sym() { return (window.App && window.App.currentSymbol) || ''; }

  // ---- switching ------------------------------------------------------------
  // Replay time before the last switch. A filtered view may have to park the
  // cursor somewhere else (a night cursor in 日盤 rests after the day close),
  // so while nothing newer than that time has been played, switching again
  // restores the exact original spot.
  let _anchor = null;
  function _lastPlayedTs(R) {
    let ts = -Infinity;
    const D = R.displayBars || [];
    for (let i = Math.min(R.cursorBarIdx, D.length - 1); i >= 0; i--) {
      if (D[i] && !D[i]._placeholder) { ts = D[i].timestamp; break; }
    }
    const prev = R.subBars && R.subBars[R.cursorIdx - 1];
    if (prev && prev.timestamp > ts) ts = prev.timestamp;
    return ts;
  }
  async function select(id) {
    const sym = _sym();
    const e = _entry(sym);
    if (!e.defs.some(d => d.id === id) || e.current === id) { _render(); return; }
    const R = window.Replay;
    if (R && R.active && Number.isFinite(R.cursorTimestamp)) {
      const keep = _anchor && _anchor.sym === sym && _lastPlayedTs(R) <= _anchor.ts;
      const ts = keep ? _anchor.ts : R.cursorTimestamp;
      _anchor = { sym, ts };
      R.cursorTimestamp = ts;
    }
    e.current = id;
    _persist();
    _render();
    try { window.dispatchEvent(new CustomEvent('app:sessionChanged', { detail: { symbol: sym, session: param(sym) } })); } catch (x) {}
    if (window.App && window.App.loadTimeframe) await window.App.loadTimeframe(window.App.currentTF);
  }

  // ---- UI ---------------------------------------------------------------------
  let _btn = null, _pop = null, _editing = false;
  function _render() {
    if (!_btn) return;
    const d = current();
    _btn.querySelector('.ses-label').textContent = label(d);
    _btn.classList.toggle('ses-filtered', !!(d && d.ranges));
    _btn.title = d && d.ranges ? `${label(d)}  ${d.ranges.replace(/,/g, ', ')}` : t('session.tooltip', '交易時段');
    if (_pop && !_pop.hidden) _renderPop();
  }
  function _renderPop() {
    const sym = _sym(), e = _entry(sym);
    _pop.innerHTML = '';
    if (!_editing) {
      for (const d of e.defs) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'topbar-btn ses-item' + (d.id === e.current ? ' active' : '');
        b.innerHTML = `<span class="ses-name"></span><span class="ses-ranges"></span>`;
        b.querySelector('.ses-name').textContent = label(d);
        b.querySelector('.ses-ranges').textContent = d.ranges ? d.ranges.replace(/,/g, ', ') : t('session.allHours', '所有時段');
        b.addEventListener('click', () => { _close(); select(d.id); });
        _pop.appendChild(b);
      }
      const ed = document.createElement('button');
      ed.type = 'button';
      ed.className = 'topbar-btn ses-edit';
      ed.textContent = t('session.edit', '編輯時段…');
      ed.addEventListener('click', ev => { ev.stopPropagation(); _editing = true; _renderPop(); });
      _pop.appendChild(ed);
      return;
    }
    // Editor: name + ranges per row (全盤 is fixed).
    const head = document.createElement('div');
    head.className = 'ses-head';
    head.textContent = `${sym} · ${t('session.editTitle', '交易時段（交易所時間）')}`;
    _pop.appendChild(head);
    const rows = document.createElement('div');
    rows.className = 'ses-rows';
    _pop.appendChild(rows);
    const draft = e.defs.filter(d => d.id !== 'full').map(d => ({ ...d, nameText: label(d) }));
    const addRow = d => {
      const r = document.createElement('div');
      r.className = 'ses-row';
      r.innerHTML = `<input class="ses-in-name" type="text"><input class="ses-in-ranges" type="text" placeholder="08:45-13:45"><button type="button" class="ses-del">✕</button>`;
      r.querySelector('.ses-in-name').value = d.nameText || '';
      r.querySelector('.ses-in-ranges').value = (d.ranges || '').replace(/,/g, ', ');
      r.querySelector('.ses-del').addEventListener('click', () => r.remove());
      r._def = d;
      rows.appendChild(r);
    };
    draft.forEach(addRow);
    const hint = document.createElement('div');
    hint.className = 'ses-hint';
    hint.textContent = t('session.hint', '例：08:45-13:45，可用逗號分多段；跨午夜如 15:00-05:00');
    _pop.appendChild(hint);
    const err = document.createElement('div');
    err.className = 'ses-err';
    _pop.appendChild(err);
    const bar = document.createElement('div');
    bar.className = 'ses-bar';
    const mk = (txt, cls, fn) => { const b = document.createElement('button'); b.type = 'button'; b.className = 'ses-btn ' + cls; b.textContent = txt; b.addEventListener('click', fn); bar.appendChild(b); };
    mk(t('session.add', '＋ 新增時段'), 'ses-add', () => addRow({ id: null, nameText: '', ranges: '' }));
    mk(t('session.reset', '還原預設'), '', () => { e.defs = _defaults(sym); e.current = 'full'; _persist(); _editing = false; _render(); select('full'); });
    mk(t('session.cancel', '取消'), '', () => { _editing = false; _renderPop(); });
    mk(t('session.save', '儲存'), 'primary', () => {
      const defs = [e.defs.find(d => d.id === 'full')];
      for (const r of rows.querySelectorAll('.ses-row')) {
        const name = r.querySelector('.ses-in-name').value.trim();
        const raw = r.querySelector('.ses-in-ranges').value;
        const ranges = normalizeRanges(raw);
        if (!name || !ranges) {
          err.textContent = `${t('session.bad', '時段格式錯誤')}: ${name || '?'} ${raw}`;
          return;
        }
        const old = r._def || {};
        const id = old.id || ('s' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5));
        // keep the i18n built-in label when the user didn't rename it
        const keepI18n = old.id && !old.name && name === label(old);
        defs.push({ id, name: keepI18n ? null : name, ranges });
      }
      const prevCur = current(sym);
      e.defs = defs;
      const still = defs.find(d => d.id === e.current);
      const changed = !still || still.ranges !== prevCur.ranges;
      if (!still) e.current = 'full';
      _persist();
      _editing = false;
      _render();
      if (changed && window.App && window.App.loadTimeframe) {
        try { window.dispatchEvent(new CustomEvent('app:sessionChanged', { detail: { symbol: sym, session: param(sym) } })); } catch (x) {}
        window.App.loadTimeframe(window.App.currentTF);
      }
    });
    _pop.appendChild(bar);
  }
  function _close() { if (_pop) _pop.hidden = true; _editing = false; if (_wrap) _wrap.classList.remove('open'); }
  let _wrap = null;

  function init() {
    const tf = document.getElementById('tf-display');
    if (!tf || document.getElementById('session-btn')) return;
    _wrap = document.createElement('div');
    _wrap.className = 'tb-menu';
    _wrap.id = 'session-menu';
    _wrap._wired = true;   // opt out of app.js _initTopbarMenus (it would close the editor on any button)
    _btn = document.createElement('button');
    _btn.type = 'button';
    _btn.id = 'session-btn';
    _btn.className = 'tf-btn tb-menu-trigger';
    _btn.innerHTML = `<span class="ses-label"></span><svg class="tb-chev" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
    _pop = document.createElement('div');
    _pop.className = 'tb-menu-pop ses-pop';
    _pop.hidden = true;
    _wrap.appendChild(_btn);
    _wrap.appendChild(_pop);
    const sep = document.createElement('span');
    sep.className = 'sep';
    tf.after(sep, _wrap);
    _btn.addEventListener('click', ev => {
      ev.stopPropagation();
      if (_pop.hidden) { _editing = false; _pop.hidden = false; _wrap.classList.add('open'); _renderPop(); }
      else _close();
    });
    _pop.addEventListener('click', ev => ev.stopPropagation());
    _pop.addEventListener('keydown', ev => ev.stopPropagation());   // typing ranges must not trigger chart shortcuts
    document.addEventListener('click', () => { if (!_pop.hidden) _close(); });
    window.addEventListener('app:symbolChanged', () => { _close(); _anchor = null; _render(); });
    document.addEventListener('i18n:change', () => _render());   // labels follow the UI language
    _render();
    // The boot symbol is set after this runs (no symbolChanged event) —
    // re-label once it is known.
    let tries = 0;
    const waitSym = setInterval(() => {
      if (_sym() || ++tries > 100) { clearInterval(waitSym); _render(); }
    }, 100);
  }

  window.Sessions = { init, list, current, param, apply, select, label, normalizeRanges };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
