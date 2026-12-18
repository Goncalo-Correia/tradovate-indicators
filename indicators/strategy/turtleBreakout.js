// ============================================================================
// Turtle Breakout — Tradovate custom indicator
// ----------------------------------------------------------------------------
// Port of the "Turtle Breakout - Revelio" Pine script, with every lookback
// counted in CANDLES of the chart, not in trading days.
//
// Long-only breakout system:
//   Window: new trades only from START (10:00 ET, 30 min after the New York
//           open) until FLAT (16:00 ET), Monday to Friday.
//   Entry : a candle inside the window trades above the UPPER LEVEL (highest
//           high of the previous N candles). Fill = max(upper level, open).
//   Stop  : fill - atrMult x ATR, fixed for the whole trade (ATR over
//           `atrPeriod` candles, Wilder smoothing, through the previous closed
//           candle).
//   Exit  : the LOWER LEVEL (lowest low of the previous M candles). The trade
//           exits at whichever of (stop, lower level) is HIGHER. On the
//           breakout candle only the ATR stop is live.
//   Session close: an open trade is closed at the close of the candle that
//           reaches FLAT (16:00 ET) and is NOT re-opened when the market
//           reopens. The signal resets, so the next trade needs a fresh
//           breakout inside the next window.
//
// This is an indicator: it draws, it does not place orders. The same rules
// trade for real in trading-view/strategy/turtleBreakout.pine and
// ninja-trader/strategy/turtleBreakoutStrategy.cs.
//
// Plots: Upper level (teal), Lower level (orange), EMA (gold, display only -
// it does not filter trades), Active exit (red, only while in a trade), Entry
// dot (green), Exit dot (red). Dots need predef.plotters.singleline; if the
// bundled predef lacks it, the default line plotter is used and the dots are
// not drawn.
//
// Limitations:
//   - Use a regular 1/5/15/30-minute chart: the session-close candle is found
//     from the bar spacing (smallest gap between bar timestamps). Tick/range
//     charts are not supported.
//   - `d.timestamp()` is assumed to be the candle OPEN time (TIMESTAMP_IS_OPEN).
//   - ET/DST is hand-rolled (no Intl), no holiday calendar. If no candle
//     reaches FLAT (early close), the trade is closed at the next candle's open.
// ============================================================================

const predef = require("./tools/predef");
const meta = require("./tools/meta");

// ============================== CONFIG ======================================
const ENTRY_COLOR = "#26A69A";
const EXIT_COLOR = "#FF9800";
const EMA_COLOR = "#FFD700";
const STOP_COLOR = "#F23645";
const MARK_BUY_COLOR = "#00E676";
const MARK_SELL_COLOR = "#F23645";
const BAND_WIDTH = 2;

const TIMESTAMP_IS_OPEN = true;   // false if bar timestamps are candle CLOSE times
// ============================================================================

// -------- US Eastern time (DST-aware, no Intl dependency) -------------------
function nthSundayOfMonth(year, monthIndex, n) {
    const firstDow = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
    const firstSunday = 1 + ((7 - firstDow) % 7);
    return firstSunday + (n - 1) * 7;
}

function easternOffsetHours(date) {
    const y = date.getUTCFullYear();
    const dstStart = Date.UTC(y, 2, nthSundayOfMonth(y, 2, 2), 7);
    const dstEnd = Date.UTC(y, 10, nthSundayOfMonth(y, 10, 1), 6);
    const t = date.getTime();
    return (t >= dstStart && t < dstEnd) ? -4 : -5;
}

// Milliseconds on the Eastern wall clock (read with getUTC*).
function wallMs(date) {
    return date.getTime() + easternOffsetHours(date) * 3600000;
}

const DAY_MS = 86400000;

class TurtleBreakout {
    init() {
        this.N = Math.max(2, this.props.entryPeriod);
        this.M = Math.max(2, this.props.exitPeriod);
        this.atrLen = Math.max(2, this.props.atrPeriod);
        this.mult = this.props.atrMult;
        this.emaLen = Math.max(1, this.props.emaPeriod);
        this.startMin = this.props.startHour * 60 + this.props.startMinute;
        this.flatMin = this.props.flatHour * 60 + this.props.flatMinute;

        // Per-candle history keyed by map()'s index (idempotent on re-runs).
        this.highs = [];
        this.lows = [];
        this.snaps = [];   // machine state AFTER each index
        this.barMs = undefined;   // smallest positive gap between timestamps
        this.lastTs = undefined;
        this.lastIdx = -1;
    }

    freshState() {
        return {
            atr: undefined, atrSum: 0, atrCount: 0, prevClose: undefined,
            ema: undefined,
            long: false, stop: undefined, deadline: undefined
        };
    }

    // Monday-Friday, candle open in [start, flat).
    inWindow(wall) {
        const w = new Date(wall);
        const dow = w.getUTCDay();
        const mins = w.getUTCHours() * 60 + w.getUTCMinutes();
        return dow !== 0 && dow !== 6 && mins >= this.startMin && mins < this.flatMin;
    }

    map(d, index) {
        const date = d.timestamp();
        const ts = date.getTime();
        if (index > 0 && this.lastTs !== undefined && ts > this.lastTs && this.lastIdx === index - 1) {
            const gap = ts - this.lastTs;
            if (this.barMs === undefined || gap < this.barMs) this.barMs = gap;
        }
        this.lastTs = ts;
        this.lastIdx = index;

        const high = d.high(), low = d.low(), open = d.open(), close = d.close();
        const prev = index > 0 ? this.snaps[index - 1] : undefined;
        const s = prev ? Object.assign({}, prev) : this.freshState();
        const prevAtr = s.atr;   // ATR through the previous candle

        // Levels from the previous N / M candles (not including this one).
        let entryLevel, exitLevel;
        if (index >= this.N) {
            entryLevel = -Infinity;
            for (let i = index - this.N; i < index; i++) entryLevel = Math.max(entryLevel, this.highs[i]);
        }
        if (index >= this.M) {
            exitLevel = Infinity;
            for (let i = index - this.M; i < index; i++) exitLevel = Math.min(exitLevel, this.lows[i]);
        }
        this.highs[index] = high;
        this.lows[index] = low;

        // Wilder ATR, folded in after the levels so this candle uses prevAtr.
        const tr = s.prevClose === undefined
            ? high - low
            : Math.max(high - low, Math.abs(high - s.prevClose), Math.abs(low - s.prevClose));
        if (s.atr === undefined) {
            s.atrSum += tr;
            s.atrCount++;
            if (s.atrCount === this.atrLen) s.atr = s.atrSum / this.atrLen;
        } else {
            s.atr = (s.atr * (this.atrLen - 1) + tr) / this.atrLen;
        }
        s.prevClose = close;

        // EMA (display only), seeded with the first close.
        const alpha = 2 / (this.emaLen + 1);
        s.ema = s.ema === undefined ? close : alpha * close + (1 - alpha) * s.ema;

        let entryMark, exitMark;

        if (entryLevel !== undefined && exitLevel !== undefined && prevAtr !== undefined) {
            const wall = wallMs(date);
            const barEnd = this.barMs !== undefined
                ? (TIMESTAMP_IS_OPEN ? wall + this.barMs : wall) : wall;
            const wasLong = s.long;

            if (wasLong && wall >= s.deadline) {
                // Missed the scheduled close (session break / gap): out at the open.
                exitMark = open;
                s.long = false;
            } else if (wasLong) {
                const level = Math.max(s.stop, exitLevel);
                if (low < level) {
                    exitMark = Math.min(open, level);
                    s.long = false;
                }
            } else if (this.inWindow(wall) && high > entryLevel) {
                const fill = Math.max(entryLevel, open);
                entryMark = fill;
                s.stop = fill - this.mult * prevAtr;
                s.long = true;
                s.deadline = Math.floor(wall / DAY_MS) * DAY_MS + this.flatMin * 60000;
                if (low < s.stop) {
                    exitMark = s.stop;
                    s.long = false;
                }
            }

            // Scheduled close at the end of the candle that reaches FLAT.
            if (s.long && barEnd >= s.deadline) {
                exitMark = close;
                s.long = false;
            }
        }

        this.snaps[index] = s;

        const activeStop = s.long ? Math.max(s.stop, exitLevel !== undefined ? exitLevel : s.stop) : undefined;
        return {
            entryBand: entryLevel,
            exitBand: exitLevel,
            ema: s.ema,
            activeStop,
            entryMark,
            exitMark
        };
    }
}

function intParam(def, min, max) {
    return { type: "number", def, restrictions: { min, max, step: 1 } };
}

const lineStyle = (color) => predef.styles.plot({ color, lineWidth: BAND_WIDTH });
const dotStyle = (color) => predef.styles.plot({ color, lineWidth: 5 });

const hasLine = predef.plotters && typeof predef.plotters.singleline === "function";
const plotter = hasLine ? [
    predef.plotters.singleline("entryBand"),
    predef.plotters.singleline("exitBand"),
    predef.plotters.singleline("ema"),
    predef.plotters.singleline("activeStop"),
    predef.plotters.dots("entryMark"),
    predef.plotters.dots("exitMark")
] : undefined;

const styles = {
    entryBand: lineStyle(ENTRY_COLOR),
    exitBand: lineStyle(EXIT_COLOR),
    ema: lineStyle(EMA_COLOR),
    activeStop: lineStyle(STOP_COLOR),
    entryMark: dotStyle(MARK_BUY_COLOR),
    exitMark: dotStyle(MARK_SELL_COLOR)
};

const exported = {
    name: "turtleBreakout",
    description: "Turtle Breakout (N-candle high entry, M-candle low exit, ATR stop)",
    calculator: TurtleBreakout,
    // Session params are NEW names on purpose: Tradovate keeps an instance's
    // saved param values when its code is replaced, so reusing the old
    // closeHour/closeMinute (16:30) would silently override the 16:00 default.
    params: {
        entryPeriod: intParam(20, 2, 400),
        exitPeriod: intParam(10, 2, 400),
        atrPeriod: predef.paramSpecs.period(20),
        atrMult: { type: "number", def: 2, restrictions: { min: 0.5, max: 20, step: 0.5 } },
        emaPeriod: predef.paramSpecs.period(20),
        startHour: intParam(10, 0, 23),
        startMinute: intParam(0, 0, 59),
        flatHour: intParam(16, 0, 23),
        flatMinute: intParam(0, 0, 59)
    },
    plots: {
        entryBand: { title: "Upper level" },
        exitBand: { title: "Lower level" },
        ema: { title: "EMA" },
        activeStop: { title: "Active exit" },
        entryMark: { title: "Entry" },
        exitMark: { title: "Exit" }
    },
    inputType: meta.InputType.BARS,
    areaChoice: meta.AreaChoice.OVERLAY,
    tags: ["Custom Indicators"],
    schemeStyles: {
        dark: styles,
        light: styles
    }
};
if (plotter) exported.plotter = plotter;

module.exports = exported;
