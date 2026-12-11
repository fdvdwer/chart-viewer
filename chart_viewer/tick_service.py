"""
tick_service.py — per-trading-day tick files → chart-time ticks / N-second bars.

Layout (see docs/specs/tick-replay-spec.md §3.1):
    <data_dir>/ticks/<SYMBOL>/<YYYY-MM-DD>.csv
    ts,price,volume,tick_type
    2026-12-02 15:00:00.021000,41128.0,27,1

`ts` is the exchange wall clock (Taipei for TXF). The 1-min files label each
bar by its END minute and data_service reads that wall clock as US/Eastern, so
a tick maps to chart time as:

    chart_ts = (wall clock + 60 s) localized as US/Eastern → UTC

which makes ticks in [08:45:00, 08:46:00) land inside the bar the 1-min file
labels 08:46 (verified 100% OHLC+volume match on TXF1 2026-12-03).
"""
from __future__ import annotations

import os
import glob
import threading
from collections import OrderedDict
from datetime import date

import numpy as np
import pandas as pd

ET_TZ = "US/Eastern"
TICK_DIRNAME = "ticks"
_LRU_DAYS = 30

_lock = threading.Lock()
_day_cache: "OrderedDict[tuple, pd.DataFrame]" = OrderedDict()
# symbol -> (dir_mtime, list[(day, first_ms, last_ms)])
_coverage_cache: dict[str, tuple[float, list[tuple[date, int, int]]]] = {}
_span_cache: dict[tuple, tuple] = {}   # (symbol, path, mtime, size) -> (first_ms, last_ms) | ()


def _sym_dir(data_dir: str, symbol: str) -> str:
    # Session keys ("TXF1@08:45-13:45") read the base symbol's tick folder.
    return os.path.join(data_dir, TICK_DIRNAME, symbol.split('@', 1)[0])


def _day_path(data_dir: str, symbol: str, day: date) -> str:
    return os.path.join(_sym_dir(data_dir, symbol), f"{day.isoformat()}.csv")


def load_day(data_dir: str, symbol: str, day: date) -> pd.DataFrame:
    """One trading day's ticks indexed by chart-time UTC (ns), columns
    price/volume. Empty DataFrame if the file is missing. A session key
    (data_service._resolve_symbol) keeps only that session's prints."""
    if '@' in symbol:
        import data_service
        base, ranges = data_service.split_session_key(symbol)
        t = load_day(data_dir, base, day)
        if t.empty or not ranges:
            return t
        # chart_ts = wall + 60 s, so a print's bar label is its chart time
        # floored to the minute — same (open, close] rule as the 1-min bars.
        et = t.index.tz_convert(ET_TZ)
        return t[data_service.session_label_mask(et.hour * 60 + et.minute, ranges)]
    path = _day_path(data_dir, symbol, day)
    try:
        st = os.stat(path)
    except OSError:
        return pd.DataFrame(columns=["price", "volume", "side"])
    key = (path, st.st_mtime, st.st_size)
    with _lock:
        if key in _day_cache:
            _day_cache.move_to_end(key)
            return _day_cache[key]
    raw = pd.read_csv(path)
    wall = pd.to_datetime(raw["ts"], format="%Y-%m-%d %H:%M:%S.%f") + pd.Timedelta(seconds=60)
    # Same localize rule as data_service._parse_csv_to_df ('infer' resolves the
    # repeated hour on the US fall-back night from the monotonic sequence).
    try:
        loc = wall.dt.tz_localize(ET_TZ, ambiguous="infer", nonexistent="shift_forward")
    except Exception:
        loc = wall.dt.tz_localize(ET_TZ, ambiguous="NaT", nonexistent="shift_forward")
    idx = loc.dt.tz_convert("UTC")
    # side: 1 = 外盤 (buy aggressor), 2 = 內盤 (sell aggressor), 0 = unknown
    side = (raw["tick_type"].fillna(0).astype(np.int8).values if "tick_type" in raw.columns
            else np.zeros(len(raw), dtype=np.int8))
    df = pd.DataFrame({"price": raw["price"].astype(float).values,
                       "volume": raw["volume"].astype(np.int64).values,
                       "side": side},
                      index=pd.DatetimeIndex(idx))
    df = df[df.index.notna()]
    # Stable sort keeps same-timestamp ticks in file (= exchange) order.
    df = df.sort_index(kind="stable")
    with _lock:
        _day_cache[key] = df
        while len(_day_cache) > _LRU_DAYS:
            _day_cache.popitem(last=False)
    return df


def coverage(data_dir: str | None, symbol: str) -> list[tuple[date, int, int]]:
    """[(trading_day, first_chart_ms, last_chart_ms)] for every tick file of
    `symbol`, sorted. Cached on the folder's mtime (adding/removing a file
    bumps it)."""
    if not data_dir:
        return []
    d = _sym_dir(data_dir, symbol)
    try:
        mt = os.stat(d).st_mtime
    except OSError:
        return []
    hit = _coverage_cache.get(symbol)
    if hit and hit[0] == mt:
        return hit[1]
    # Per-file span cache: a folder change (e.g. a backfill adding one day
    # every few seconds) only parses the NEW/changed files — re-reading all
    # ~100+ days on every bump took 6 s+ and stalled session/replay switches.
    out = []
    for p in sorted(glob.glob(os.path.join(d, "*.csv"))):
        try:
            day = date.fromisoformat(os.path.splitext(os.path.basename(p))[0])
            st = os.stat(p)
        except (ValueError, OSError):
            continue
        key = (symbol, p, st.st_mtime, st.st_size)
        span = _span_cache.get(key)
        if span is None:
            df = load_day(data_dir, symbol, day)
            span = None if df.empty else (int(df.index[0].value // 10**6),
                                          int(df.index[-1].value // 10**6))
            _span_cache[key] = span or ()
        if span:
            out.append((day, span[0], span[1]))
    _coverage_cache[symbol] = (mt, out)
    return out


def seconds_bars(data_dir: str, symbol: str, day: date, secs: int) -> pd.DataFrame:
    """N-second OHLCV bars (label/closed = left, chart time) for one day."""
    t = load_day(data_dir, symbol, day)
    if t.empty:
        return pd.DataFrame(columns=["open", "high", "low", "close", "volume"])
    rule = f"{secs}s"
    px = t["price"].resample(rule, label="left", closed="left")
    out = px.ohlc()
    out["volume"] = t["volume"].resample(rule, label="left", closed="left").sum()
    out = out.dropna(subset=["open"])
    out["volume"] = out["volume"].astype(np.int64)
    return out


# ---- Per-bar intrabar resistance (Tick Resistance indicator) ---------------
# For every display bar, from the prints inside it (in order):
#   push_up = high - open,  ret_up = high - lowest print AFTER the high
#   pos_res (正阻力) = ret_up / push_up   (None when push_up < th: no real attempt)
#   push_dn = open - low,   ret_dn = highest print AFTER the low - low
#   neg_res (反阻力) = ret_dn / push_dn
#   up leg = lowest print before the high → the high (size, seconds, 外/內 volume)
#   dn leg = highest print before the low → the low
#   legs = zigzag swings of >= th points (bid/ask bounce filtered) = how much
#          the bar went back and forth.
def _zigzag_legs(p: np.ndarray, th: float) -> int:
    n = len(p)
    if n < 2:
        return 0
    legs, d, ext = 0, 0, p[0]
    for x in p[1:]:
        if d == 0:
            if x - p[0] >= th: d, ext, legs = 1, x, 1
            elif p[0] - x >= th: d, ext, legs = -1, x, 1
        elif d == 1:
            if x >= ext: ext = x
            elif ext - x >= th: d, ext, legs = -1, x, legs + 1
        else:
            if x <= ext: ext = x
            elif x - ext >= th: d, ext, legs = 1, x, legs + 1
    return legs


def _bar_stats(ts: np.ndarray, p: np.ndarray, v: np.ndarray, side: np.ndarray, th: float) -> dict:
    o, c = float(p[0]), float(p[-1])
    iH, iL = int(np.argmax(p)), int(np.argmin(p))
    h, l = float(p[iH]), float(p[iL])

    def leg(i0: int, i1: int) -> dict:
        sl = slice(i0 + 1, i1 + 1)
        vv, ss = v[sl], side[sl]
        return {"size": abs(float(p[i1] - p[i0])),
                "secs": max(0.0, float(ts[i1] - ts[i0]) / 1000.0),
                "buy": int(vv[ss == 1].sum()), "sell": int(vv[ss == 2].sum())}

    push_up, push_dn = h - o, o - l
    ret_up = h - float(p[iH:].min())
    ret_dn = float(p[iL:].max()) - l
    up_leg = leg(int(np.argmin(p[:iH + 1])), iH)
    dn_leg = leg(int(np.argmax(p[:iL + 1])), iL)
    return {
        "o": o, "h": h, "l": l, "c": c, "n": int(len(p)),
        "vol": int(v.sum()), "buy": int(v[side == 1].sum()), "sell": int(v[side == 2].sum()),
        "push_up": push_up, "ret_up": ret_up,
        "pos_res": (ret_up / push_up) if push_up >= th else None,
        "push_dn": push_dn, "ret_dn": ret_dn,
        "neg_res": (ret_dn / push_dn) if push_dn >= th else None,
        "up_leg": up_leg, "dn_leg": dn_leg,
        "legs": _zigzag_legs(p, th),
    }


def ticks_between(data_dir: str, symbol: str, t0: int, t1: int):
    """Prints with chart time in [t0, t1) ms, in exchange order, as numpy
    arrays (ms, price, volume, side)."""
    empty = (np.zeros(0, np.int64), np.zeros(0, float), np.zeros(0, np.int64), np.zeros(0, np.int8))
    if not data_dir or t1 <= t0:
        return empty
    days = [d for d, a, b in coverage(data_dir, symbol) if b >= t0 and a < t1]
    frames = [f for f in (load_day(data_dir, symbol, d) for d in days) if not f.empty]
    if not frames:
        return empty
    t = pd.concat(frames) if len(frames) > 1 else frames[0]
    tms = (t.index.asi8 // 10**6).astype(np.int64)
    m = (tms >= t0) & (tms < t1)
    sd = (t["side"].to_numpy(dtype=np.int8)[m] if "side" in t.columns
          else np.zeros(int(m.sum()), dtype=np.int8))
    return (tms[m], t["price"].to_numpy(dtype=float)[m],
            t["volume"].to_numpy(dtype=np.int64)[m], sd)


def bar_stats(data_dir: str, symbol: str, bar_ts: list[int], tf_ms: int,
              asof_ms: int | None = None, th: float = 10.0) -> list[dict | None]:
    """Stats per bar (bar_ts = sorted chart-time ms of bar starts, each bar
    spans [ts, min(ts + tf_ms, next ts))). Only prints with chart time <
    asof_ms count (replay: no lookahead into the forming bar). None for a bar
    with no prints."""
    if not data_dir or not bar_ts:
        return []
    bts = np.asarray(bar_ts, dtype=np.int64)
    t0 = int(bts[0])
    t1 = int(bts[-1]) + int(tf_ms)
    if asof_ms is not None:
        t1 = min(t1, int(asof_ms))
    out: list[dict | None] = [None] * len(bts)
    tms, px, vol, sd = ticks_between(data_dir, symbol, t0, t1)
    if not len(tms):
        return out
    nxt = np.r_[bts[1:], np.iinfo(np.int64).max]
    ends = np.minimum(bts + int(tf_ms), nxt)
    lo = np.searchsorted(tms, bts, side="left")
    hi = np.searchsorted(tms, ends, side="left")
    for k in range(len(bts)):
        a, b = int(lo[k]), int(hi[k])
        if b > a:
            out[k] = _bar_stats(tms[a:b], px[a:b], vol[a:b], sd[a:b], th)
    return out
