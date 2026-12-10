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
        return pd.DataFrame(columns=["price", "volume"])
    key = (path, st.st_mtime, st.st_size)
    with _lock:
        if key in _day_cache:
            _day_cache.move_to_end(key)
            return _day_cache[key]
    raw = pd.read_csv(path, usecols=["ts", "price", "volume"])
    wall = pd.to_datetime(raw["ts"], format="%Y-%m-%d %H:%M:%S.%f") + pd.Timedelta(seconds=60)
    # Same localize rule as data_service._parse_csv_to_df ('infer' resolves the
    # repeated hour on the US fall-back night from the monotonic sequence).
    try:
        loc = wall.dt.tz_localize(ET_TZ, ambiguous="infer", nonexistent="shift_forward")
    except Exception:
        loc = wall.dt.tz_localize(ET_TZ, ambiguous="NaT", nonexistent="shift_forward")
    idx = loc.dt.tz_convert("UTC")
    df = pd.DataFrame({"price": raw["price"].astype(float).values,
                       "volume": raw["volume"].astype(np.int64).values},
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
