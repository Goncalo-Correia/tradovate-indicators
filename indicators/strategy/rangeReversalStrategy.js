// ============================================================================
// 20-Range Reversal Strategy — Tradovate custom indicator
// ----------------------------------------------------------------------------
// Port of the TradingView "20-Range Reversal Strategy" (Pine v6). A Tradovate
// custom indicator cannot place orders, so this one SIMULATES the strategy bar
// by bar and draws what it would have done: signals, entry / stop / target
// lines, exit labels and a running P&L HUD.
//
// BUY
//   1. Signal candle A closes BELOW the EMA, trades below the lower range line
//      (lowest low of the N candles BEFORE it) and closes RED.
//   2. The NEXT candle B closes GREEN and back above that line.
//   -> Long at the open of the bar after B.
// SELL is the mirror: A closes above the EMA, pokes above the upper line and
// closes GREEN; B closes RED back below it.
//
// EXITS (all $ amounts are per trade = all contracts, converted to price with
// the contract's $ per point: ES 50, MES 5, NQ 20, MNQ 2 - detected from the
// chart; the `pointValueOverride` param overrides it when > 0)
//   * Stop   = `slUsd` from B's CLOSE, or (slUsd = 0) the LOW/HIGH of candle B,
//              or the broken range line when `stopAtCandle` is off.
//   * Target = `tpUsd` from the fill.
//   * Break-even: once a CLOSED bar reaches `beTriggerUsd` of profit the stop moves
//     to entry +/- `beOffsetUsd`, from the next bar on. It only ever tightens.
//   * Window end: the trade is closed at the next open after the entry window.
//   * Optional daily loss limit (trading day rolls at 18:00 ET).
//   * An opposite signal reverses the position; a same-side signal while
//     already in that position is ignored (the stop is not reset).
//
// FILTERS: entry window (default 10:00-16:00 ET), ATR below a max value,
// long/short toggles.
//
// HOW FILLS ARE SIMULATED (same rules as TradingView's broker emulator)
//   * Entries / window-end exits fill at the NEXT bar's open.
//   * A stop or target already crossed at the open fills at the open.
//   * When a bar touches both stop and target, the side nearer the open is
//     assumed to have been hit first (open->high->low if the high is closer).
//   * No commission or slippage.
//
// LIMITATIONS
//   * This is a simulation drawn on the chart, not an auto-trader.
//   * Signals on the LIVE candle can appear and disappear until it closes.
//   * $ per point is detected for ES / MES / NQ / MNQ only (POINT_VALUES).
//     On any other symbol set `pointValueOverride`; until then the HUD warns
//     and NQ's 20 is used.
//   * Prices are not rounded to the tick size.
//   * `d.timestamp()` is assumed to be the candle OPEN time (entry window).
//   * TradingView counterpart: trading-view/strategy/rangeReversalStrategy.pine (a real
//     Pine `strategy`, so it has TradingView's full backtest report).
//
// State is kept per bar index (this.st[index]) so the live candle, which
// Tradovate maps repeatedly, never double-counts. Depends only on
// ./tools/predef, ./tools/meta and ./tools/graphics. EMA and ATR are computed
// inline; timezone handled without Intl.
// ============================================================================

const predef = require("./tools/predef");
const meta = require("./tools/meta");
const { du, px, op } = require("./tools/graphics");

// ============================== CONFIG ======================================
// Default value of every setting. Edit here to change what a NEWLY ADDED copy
// of the indicator starts with; each one can also be changed per chart in the
// indicator's settings. NOTE: an indicator already on a chart keeps the values
// it saved, so after editing these either change them in its settings or
// remove and re-add the indicator.
const DEFAULTS = {
    rangeLen: 20,            // range lookback (candles)
    emaLen: 20,              // EMA period
    pointValueOverride: 0,   // $ per point; 0 = auto (ES 50, MES 5, NQ 20, MNQ 2)
    contracts: 1,            // contracts per trade ($ amounts are per trade)
    tpUsd: 200,              // take profit, $ from the fill
    slUsd: 200,              // stop loss, $ from candle B's close (0 = candle/range stop)
    stopAtCandle: false,     // when slUsd is 0: candle B low/high (off = range line)
    beTriggerUsd: 50,        // move stop to break-even after $ of profit
    beOffsetUsd: 10,         // break-even stop = entry +/- $
    useAtrFilter: true,      // only enter while ATR < maxAtr
    atrLen: 14,
    maxAtr: 30,              // price points
    useWindow: true,         // only enter inside the window
    windowStart: 1000,       // ET, HHMM
    windowEnd: 1600,         // ET, HHMM
    closeAtEnd: true,        // close the trade when the window ends
    useDayLimit: true,       // daily loss limit
    maxDayLoss: 400,         // $
    allowLong: true,
    allowShort: true,
    showRange: true,         // draw range lines + EMA
    showTrades: true         // draw trade lines + exit labels
};

const TRADE_DAY_ROLL_MIN = 18 * 60;   // daily-loss-limit day starts at 18:00 ET

const SHOW_EXIT_LABELS = true;        // "TP +$500" / "SL -$240" / "BE +$10" ...
const SHOW_HUD = true;                // position + P&L readout, top-left
const DRAW_BARS = 3000;               // exit labels drawn for the last N bars
const DOT_OFFSET_ATR = 0.3;           // signal dot distance from the candle, x ATR

// Trade levels and signal dots are PLOTS (plots render reliably in Tradovate;
// per-bar graphics such as triangle markers did not). A line plot joins
// consecutive values, so the stop loss is split over two plots (stopA/stopB)
// that take turns: every new stop level starts in the other plot, which breaks
// the line instead of drawing a slope. The new level also gets one point on
// the bar where it was decided, so even a one-bar level shows as a flat line.

const LONG_COLOR = "#22c55e";
const SHORT_COLOR = "#ef4444";
const STOP_LINE_COLOR = "#facc15";      // stop loss line - yellow
const TARGET_LINE_COLOR = "#3b82f6";    // take profit line - blue
const ENTRY_LINE_COLOR = "#9ca3af";
const LABEL_FONT_SIZE = 9;

const HUD_ORIGIN = { cs: "frame", h: "left", v: "top" };
const HUD_X = 12;
const HUD_TOP = 64;                   // below Tradovate's chart toolbar buttons
const HUD_LINE_H = 16;
const HUD_FONT = 11;

// ============================================================================

// -------- US Eastern time (DST-aware, no Intl dependency) -------------------
function nthSundayOfMonth(year, monthIndex, n) {
    const firstDow = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
    const firstSunday = 1 + ((7 - firstDow) % 7);
    return firstSunday + (n - 1) * 7;
}

function easternOffsetHours(date) {
    const y = date.getUTCFullYear();
    const dstStart = Date.UTC(y, 2, nthSundayOfMonth(y, 2, 2), 7);  // 2nd Sun Mar 02:00 EST
    const dstEnd = Date.UTC(y, 10, nthSundayOfMonth(y, 10, 1), 6);  // 1st Sun Nov 02:00 EDT
    const t = date.getTime();
    return (t >= dstStart && t < dstEnd) ? -4 : -5;
}

function dateKey(d) {
    return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

// 20261201 -> "12/01"
function dayLabel(key) {
    const mm = Math.floor(key / 100) % 100;
    const dd = key % 100;
    return (mm < 10 ? "0" : "") + mm + "/" + (dd < 10 ? "0" : "") + dd;
}

function easternParts(date) {
    const shifted = new Date(date.getTime() + easternOffsetHours(date) * 3600000);
    const rolled = new Date(shifted.getTime() + (24 * 60 - TRADE_DAY_ROLL_MIN) * 60000);
    return {
        minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes(),
        tradeDayKey: dateKey(rolled)
    };
}

// HHMM (e.g. 1000) -> minutes from midnight
function hhmmToMinutes(v) {
    const n = Math.round(v);
    return Math.floor(n / 100) * 60 + (n % 100);
}

function inWindow(minutes, startMin, endMin) {
    return startMin <= endMin
        ? (minutes >= startMin && minutes < endMin)
        : (minutes >= startMin || minutes < endMin);
}

function money(v) {
    const sign = v < 0 ? "-" : "+";
    const r = Math.round(Math.abs(v));
    return sign + "$" + r.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// $ per 1.0 price point, per contract. Tradovate's contractInfo gives the
// product ("MNQ") and contract ("MNQZ6") but not the point value.
const POINT_VALUES = { ES: 50, MES: 5, NQ: 20, MNQ: 2 };
const FALLBACK_POINT_VALUE = 20;      // used (with a HUD warning) if unknown

// Which of POINT_VALUES the chart's contract is. Tries contractInfo.product
// ("MNQ") and contractInfo.contract ("MNQZ6", "MNQZ26"), ignoring case and any
// exchange prefix ("CME:MNQ", "@MNQ", "/MNQ"). Longest names first, so MNQ is
// never mistaken for NQ, nor MES for ES.
const PRODUCTS_LONGEST_FIRST = Object.keys(POINT_VALUES).sort((x, y) => y.length - x.length);

function productOf(info) {
    if (!info) return undefined;
    const names = [info.product, info.contract]
        .map((v) => String(v || "").toUpperCase().replace(/^.*[:@/]/, "").trim())
        .filter((v) => v.length > 0);
    for (const name of names) {
        for (const prod of PRODUCTS_LONGEST_FIRST) {
            if (name === prod || new RegExp("^" + prod + "[FGHJKMNQUVXZ]\\d{1,2}$").test(name)) {
                return prod;
            }
        }
    }
    return undefined;
}

function describeContract(info) {
    if (!info) return "No contract info from Tradovate";
    return "Contract " + (info.contract || "?") + " / product " + (info.product || "?") + " not recognised";
}

// { value, label, ok } - manual override, detected contract, or fallback.
function resolvePointValue(manual, info) {
    if (manual > 0) {
        return { value: manual, label: "$" + manual + "/pt (manual override)", ok: true };
    }
    const prod = productOf(info);
    if (prod) {
        return { value: POINT_VALUES[prod], label: prod + "  $" + POINT_VALUES[prod] + "/pt (auto)", ok: true };
    }
    return {
        value: FALLBACK_POINT_VALUE,
        label: describeContract(info) + " - set pointValueOverride (using $" +
            FALLBACK_POINT_VALUE + "/pt)",
        ok: false
    };
}

function initialState() {
    return {
        ema: undefined,
        atr: undefined,
        trSum: 0,
        trCount: 0,
        close: undefined,
        // candle-A setup + the range line it broke (read by the next bar)
        longSetupA: false,
        shortSetupA: false,
        lowerLine: undefined,
        upperLine: undefined,
        // position: dir 1 long, -1 short, 0 flat
        dir: 0,
        entry: undefined,
        stop: undefined,
        target: undefined,
        // orders to fill at the next open
        pendingDir: 0,
        pendingStop: undefined,
        pendingClose: undefined,      // reason text, or undefined
        // results
        tradeSeq: 0,                  // trades opened so far (id source)
        tradeId: undefined,           // id of the open trade
        segCount: 0,                  // stop-line segments so far (A/B parity)
        segKey: undefined,            // "tradeId:level" of the current segment
        realized: 0,
        trades: 0,
        wins: 0,
        tradeDayKey: undefined,
        dayStartEq: 0,
        // HUD stats per trading day (rolls at 18:00 ET): the current one and
        // the last earlier one that had trades
        sessKey: undefined,
        sessTrades: 0,
        sessWins: 0,
        sessNet: 0,
        lastKey: undefined,
        lastTrades: 0,
        lastWins: 0,
        lastNet: 0
    };
}

class RangeReversalStrategy {
    init() {
        this.bars = [];               // { h, l } per index
        this.st = [];                 // state AFTER each bar, per index
        this.marks = [];              // exit events on each bar, per index
        this.pv = undefined;          // resolved on the first map() call
    }

    // Lowest low / highest high of bars [from, to] inclusive.
    extremes(from, to) {
        let lo = Infinity;
        let hi = -Infinity;
        for (let k = from; k <= to; ++k) {
            const b = this.bars[k];
            if (!b) {
                return undefined;
            }
            if (b.l < lo) lo = b.l;
            if (b.h > hi) hi = b.h;
        }
        return { lo, hi };
    }

    map(d, index) {
        const p = this.props;
        const o = d.open();
        const h = d.high();
        const l = d.low();
        const c = d.close();
        const qty = Math.max(1, p.contracts);
        if (!this.pv || !this.pv.ok) {
            // contractInfo may only be filled in after init(); retry until known.
            this.pv = resolvePointValue(p.pointValueOverride, this.contractInfo);
        }
        const perPoint = this.pv.value * qty;         // $ per 1.0 price move
        const usd = (v) => v / perPoint;              // $ -> price distance

        this.bars[index] = { h, l };
        const prev = this.st[index - 1] || initialState();
        const s = Object.assign({}, prev);

        // New trading day: keep the finished one (if it traded) for the HUD.
        const et = easternParts(d.timestamp());
        if (s.sessKey !== et.tradeDayKey) {
            if (s.sessTrades > 0) {
                s.lastKey = s.sessKey;
                s.lastTrades = s.sessTrades;
                s.lastWins = s.sessWins;
                s.lastNet = s.sessNet;
            }
            s.sessKey = et.tradeDayKey;
            s.sessTrades = s.sessWins = s.sessNet = 0;
        }

        const events = [];                            // exits on this bar
        const pnlOf = (dir, entry, exit) => (exit - entry) * dir * perPoint;
        const closeTrade = (price, reason) => {
            const pnl = pnlOf(s.dir, s.entry, price);
            s.realized += pnl;
            s.trades += 1;
            if (pnl > 0) s.wins += 1;
            s.sessTrades += 1;
            if (pnl > 0) s.sessWins += 1;
            s.sessNet += pnl;
            events.push({ dir: s.dir, price, reason, pnl });
            s.dir = 0;
            s.entry = s.stop = s.target = undefined;
        };

        // Remember the levels at the start of the bar for the trade plots.
        let plotDir = s.dir;
        let plotId = s.tradeId;
        let plotEntry = s.entry;
        let plotStop = s.stop;
        let plotTarget = s.target;

        // ---- 1. Orders queued at the previous close fill at this open -------
        if (s.pendingClose && s.dir !== 0) {
            closeTrade(o, s.pendingClose);
        }
        s.pendingClose = undefined;

        if (s.pendingDir !== 0) {
            if (s.dir === -s.pendingDir) {
                closeTrade(o, "REV");
            }
            s.dir = s.pendingDir;
            s.tradeSeq += 1;
            s.tradeId = s.tradeSeq;
            s.entry = o;
            s.stop = s.pendingStop;
            s.target = o + s.dir * usd(p.tpUsd);
            plotDir = s.dir;
            plotId = s.tradeId;
            plotEntry = s.entry;
            plotStop = s.stop;
            plotTarget = s.target;
        }
        s.pendingDir = 0;
        s.pendingStop = undefined;

        // ---- 2. Stop / target inside the bar ---------------------------------
        if (s.dir !== 0) {
            const stopReason = () =>
                (s.stop - s.entry) * s.dir >= 0 ? "BE" : "SL";
            const stopHitAtOpen = s.dir > 0 ? o <= s.stop : o >= s.stop;
            const tgtHitAtOpen = s.dir > 0 ? o >= s.target : o <= s.target;
            if (stopHitAtOpen) {
                closeTrade(o, stopReason());
            } else if (tgtHitAtOpen) {
                closeTrade(o, "TP");
            } else {
                const stopHit = s.dir > 0 ? l <= s.stop : h >= s.stop;
                const tgtHit = s.dir > 0 ? h >= s.target : l <= s.target;
                // TradingView: if the high is nearer the open, the bar went
                // open -> high -> low; otherwise open -> low -> high.
                const highFirst = (h - o) <= (o - l);
                const targetFirst = s.dir > 0 ? highFirst : !highFirst;
                if (stopHit && tgtHit) {
                    if (targetFirst) closeTrade(s.target, "TP");
                    else closeTrade(s.stop, stopReason());
                } else if (tgtHit) {
                    closeTrade(s.target, "TP");
                } else if (stopHit) {
                    closeTrade(s.stop, stopReason());
                }
            }
        }

        // ---- 3. Indicators at the close --------------------------------------
        const alpha = 2 / (p.emaLen + 1);
        s.ema = prev.ema === undefined ? c : alpha * c + (1 - alpha) * prev.ema;

        const tr = prev.close === undefined
            ? h - l
            : Math.max(h - l, Math.abs(h - prev.close), Math.abs(l - prev.close));
        if (prev.trCount < p.atrLen) {
            s.trCount = prev.trCount + 1;
            s.trSum = prev.trSum + tr;
            s.atr = s.trCount === p.atrLen ? s.trSum / p.atrLen : undefined;
        } else {
            s.atr = (prev.atr * (p.atrLen - 1) + tr) / p.atrLen;
        }
        s.close = c;

        const N = p.rangeLen;
        const prior = index >= N ? this.extremes(index - N, index - 1) : undefined;
        const shown = index + 1 >= N ? this.extremes(index - N + 1, index) : undefined;

        const green = c > o;
        const red = c < o;
        s.lowerLine = prior ? prior.lo : undefined;
        s.upperLine = prior ? prior.hi : undefined;
        s.longSetupA = !!prior && c < s.ema && l < prior.lo && red;
        s.shortSetupA = !!prior && c > s.ema && h > prior.hi && green;

        const longSignal = prev.longSetupA && green && c > prev.lowerLine;
        const shortSignal = prev.shortSetupA && red && c < prev.upperLine;

        // ---- 4. Filters --------------------------------------------------------
        const windowOk = !p.useWindow ||
            inWindow(et.minutes, hhmmToMinutes(p.windowStart), hhmmToMinutes(p.windowEnd));
        const atrOk = !p.useAtrFilter || (s.atr !== undefined && s.atr < p.maxAtr);

        const openPnl = s.dir !== 0 ? pnlOf(s.dir, s.entry, c) : 0;
        const equity = s.realized + openPnl;
        if (s.tradeDayKey !== et.tradeDayKey) {
            s.tradeDayKey = et.tradeDayKey;
            s.dayStartEq = equity;
        }
        const lossHit = p.useDayLimit && equity - s.dayStartEq <= -p.maxDayLoss;
        const canEnter = windowOk && !lossHit && atrOk;

        if (p.useWindow && p.closeAtEnd && !windowOk && s.dir !== 0) {
            s.pendingClose = "EOW";
        }
        if (lossHit && s.dir !== 0) {
            s.pendingClose = "DAY";
        }

        // ---- 5. Entries (fill next open) / break-even ------------------------
        let takenLong = false;
        let takenShort = false;
        if (canEnter && p.allowLong && longSignal && s.dir <= 0) {
            takenLong = true;
            s.pendingDir = 1;
            s.pendingStop = p.slUsd > 0 ? c - usd(p.slUsd)
                : (p.stopAtCandle ? l : prev.lowerLine);
        } else if (s.dir > 0 && h >= s.entry + usd(p.beTriggerUsd)) {
            s.stop = Math.max(s.stop, s.entry + usd(p.beOffsetUsd));
        }

        if (canEnter && p.allowShort && shortSignal && s.dir >= 0) {
            takenShort = true;
            s.pendingDir = -1;
            s.pendingStop = p.slUsd > 0 ? c + usd(p.slUsd)
                : (p.stopAtCandle ? h : prev.upperLine);
        } else if (s.dir < 0 && l <= s.entry - usd(p.beTriggerUsd)) {
            s.stop = Math.min(s.stop, s.entry - usd(p.beOffsetUsd));
        }

        // ---- 6. Output -----------------------------------------------------------
        const result = {};
        if (p.showRange) {
            if (shown) {
                result.upper = shown.hi;
                result.lower = shown.lo;
            }
            result.ema = s.ema;
        }
        if (p.showTrades) {
            // Entry / target: one plot per trade, alternating by trade id, so a
            // trade that follows straight on from another (reversal, or an exit
            // and a new fill on consecutive bars) is not joined to it by a
            // sloped segment from the old level to the new one.
            if (plotDir !== 0) {
                const alt = plotId % 2 === 0;
                result[alt ? "tradeEntryB" : "tradeEntry"] = plotEntry;
                result[alt ? "tradeTargetB" : "tradeTarget"] = plotTarget;
            }

            // Stop loss: level in force during this bar, in the plot of its
            // segment; a different level decided at this close (break-even, or
            // a new trade's stop) also gets a point here in the OTHER plot.
            const stopVals = {};
            if (plotDir !== 0) {
                const key = plotId + ":" + plotStop;
                if (key !== prev.segKey) {
                    s.segCount = prev.segCount + 1;
                    s.segKey = key;
                }
                stopVals[s.segCount % 2] = plotStop;
            }
            let nextId;
            let nextStop;
            if (s.pendingDir !== 0) {
                nextId = s.tradeSeq + 1;
                nextStop = s.pendingStop;
            } else if (s.dir !== 0) {
                nextId = s.tradeId;
                nextStop = s.stop;
            }
            if (nextStop !== undefined && (nextId + ":" + nextStop) !== s.segKey) {
                stopVals[(s.segCount + 1) % 2] = nextStop;
            }
            result.stopA = stopVals[0];
            result.stopB = stopVals[1];
        }

        // Green dot under the low (long) / red dot over the high (short) on the
        // candle where the strategy decides to enter (fills at the next open).
        const dotGap = DOT_OFFSET_ATR * (s.atr !== undefined ? s.atr : (h - l));
        if (takenLong) result.buyDot = l - dotGap;
        if (takenShort) result.sellDot = h + dotGap;

        this.marks[index] = (SHOW_EXIT_LABELS && p.showTrades) ? events : [];

        const items = [];
        if (d.isLast()) {
            this.exitItems(index).forEach((it) => items.push(it));
            if (SHOW_HUD) {
                this.hud(s, c, perPoint, atrOk, lossHit).forEach((it) => items.push(it));
            }
        }

        this.st[index] = s;

        // Assign graphics on every bar (false = nothing) so stale copies clear.
        result.graphics = items.length ? { items } : false;
        return result;
    }

    // Exit labels ("TP +$500", "BE +$10", ...) as global text from the last bar.
    exitItems(last) {
        const from = Math.max(0, last - DRAW_BARS + 1);
        const items = [];
        for (let i = from; i <= last; ++i) {
            const exits = this.marks[i];
            if (!exits) continue;
            exits.forEach((e, j) => {
                const color = e.pnl > 0 ? LONG_COLOR : (e.pnl < 0 ? SHORT_COLOR : ENTRY_LINE_COLOR);
                items.push({
                    tag: "Text",
                    key: "exit" + i + "_" + j,
                    point: { x: op(du(i), "+", px(6)), y: du(e.price) },
                    text: e.reason + " " + money(e.pnl),
                    style: { fontSize: LABEL_FONT_SIZE, fontWeight: "bold", fill: color },
                    textAlignment: "rightMiddle",
                    global: true
                });
            });
        }
        return items;
    }

    hud(s, close, perPoint, atrOk, lossHit) {
        const p = this.props;
        const GREY = "#d1d5db";
        const lines = [];

        lines.push({ text: this.pv.label, color: this.pv.ok ? GREY : "#eab308" });

        if (s.dir !== 0) {
            const open = (close - s.entry) * s.dir * perPoint;
            lines.push({
                text: (s.dir > 0 ? "LONG " : "SHORT ") + p.contracts + " @ " + s.entry.toFixed(2) +
                    "   stop " + s.stop.toFixed(2) + "   tgt " + s.target.toFixed(2),
                color: s.dir > 0 ? LONG_COLOR : SHORT_COLOR
            });
            lines.push({ text: "Open P&L " + money(open), color: open >= 0 ? LONG_COLOR : SHORT_COLOR });
        } else if (s.pendingDir !== 0) {
            lines.push({ text: (s.pendingDir > 0 ? "LONG" : "SHORT") + " at next open", color: s.pendingDir > 0 ? LONG_COLOR : SHORT_COLOR });
        } else {
            lines.push({ text: "FLAT", color: GREY });
        }

        // Session stats: today's once it has a closed trade, else the last
        // trading day that had any (not the whole loaded history).
        const statLine = (label, n, w, net) => ({
            text: label + "   Trades " + n + "   Win " + (n ? Math.round(100 * w / n) : 0) +
                "%   Net " + money(net),
            color: net >= 0 ? GREY : SHORT_COLOR
        });
        if (s.sessTrades > 0) {
            lines.push(statLine("Today", s.sessTrades, s.sessWins, s.sessNet));
        } else if (s.lastTrades > 0) {
            lines.push(statLine("Last session " + dayLabel(s.lastKey), s.lastTrades, s.lastWins, s.lastNet));
        } else {
            lines.push({ text: "No closed trades yet", color: GREY });
        }
        if (p.useAtrFilter) {
            const atrTxt = s.atr === undefined ? "n/a" : s.atr.toFixed(2);
            lines.push({
                text: "ATR " + atrTxt + (atrOk ? " < " : " >= ") + p.maxAtr + (atrOk ? "" : "  (no entries)"),
                color: atrOk ? GREY : "#eab308"
            });
        }
        if (lossHit) {
            lines.push({ text: "Daily loss limit hit", color: SHORT_COLOR });
        }

        return lines.map((ln, i) => ({
            tag: "Text",
            key: "hud" + i,
            point: { x: px(HUD_X), y: px(HUD_TOP + i * HUD_LINE_H) },
            text: ln.text,
            style: { fontSize: HUD_FONT, fontWeight: "bold", fill: ln.color },
            textAlignment: "rightMiddle",
            global: true,
            origin: HUD_ORIGIN
        }));
    }
}

const lineStyle = (color, width) => predef.styles.plot({ color, lineWidth: width });

// singleline for lines and dots for the signal marks, as in turtleBreakout.js;
// if the bundled predef lacks singleline, fall back to the default plotter.
const hasLine = predef.plotters && typeof predef.plotters.singleline === "function";
const plotter = hasLine ? [
    predef.plotters.singleline("upper"),
    predef.plotters.singleline("lower"),
    predef.plotters.singleline("ema"),
    predef.plotters.singleline("tradeEntry"),
    predef.plotters.singleline("tradeEntryB"),
    predef.plotters.singleline("tradeTarget"),
    predef.plotters.singleline("tradeTargetB"),
    predef.plotters.singleline("stopA"),
    predef.plotters.singleline("stopB"),
    predef.plotters.dots("buyDot"),
    predef.plotters.dots("sellDot")
] : undefined;

const exported = {
    name: "rangeReversalStrategy",
    description: "20-Range Reversal Strategy",
    calculator: RangeReversalStrategy,
    inputType: meta.InputType.BARS,
    areaChoice: meta.AreaChoice.OVERLAY,
    // Only predef.paramSpecs.period/number are used; everything else is the
    // documented literal shape (a missing paramSpecs helper would stop the
    // indicator from registering at all).
    params: {
        rangeLen: predef.paramSpecs.period(DEFAULTS.rangeLen),
        emaLen: predef.paramSpecs.period(DEFAULTS.emaLen),
        // 0 = auto (ES/MES/NQ/MNQ). Renamed from `pointValue` so a value saved
        // on the chart by an earlier version (20) does not override detection.
        pointValueOverride: predef.paramSpecs.number(DEFAULTS.pointValueOverride, 0.5, 0),
        contracts: predef.paramSpecs.number(DEFAULTS.contracts, 1, 1),
        tpUsd: predef.paramSpecs.number(DEFAULTS.tpUsd, 25, 1),
        slUsd: predef.paramSpecs.number(DEFAULTS.slUsd, 25, 0),
        stopAtCandle: { type: "boolean", def: DEFAULTS.stopAtCandle },
        // Renamed from beTrigger/beOffset so values saved by an earlier
        // version (trigger $100) do not override the current defaults.
        beTriggerUsd: predef.paramSpecs.number(DEFAULTS.beTriggerUsd, 25, 0),
        beOffsetUsd: predef.paramSpecs.number(DEFAULTS.beOffsetUsd, 5, 0),
        useAtrFilter: { type: "boolean", def: DEFAULTS.useAtrFilter },
        atrLen: predef.paramSpecs.period(DEFAULTS.atrLen),
        maxAtr: predef.paramSpecs.number(DEFAULTS.maxAtr, 1, 0),
        useWindow: { type: "boolean", def: DEFAULTS.useWindow },
        windowStart: predef.paramSpecs.number(DEFAULTS.windowStart, 1, 0),
        windowEnd: predef.paramSpecs.number(DEFAULTS.windowEnd, 1, 0),
        closeAtEnd: { type: "boolean", def: DEFAULTS.closeAtEnd },
        useDayLimit: { type: "boolean", def: DEFAULTS.useDayLimit },
        maxDayLoss: predef.paramSpecs.number(DEFAULTS.maxDayLoss, 25, 1),
        allowLong: { type: "boolean", def: DEFAULTS.allowLong },
        allowShort: { type: "boolean", def: DEFAULTS.allowShort },
        showRange: { type: "boolean", def: DEFAULTS.showRange },
        showTrades: { type: "boolean", def: DEFAULTS.showTrades }
    },
    plots: {
        upper: { title: "Highest high" },
        lower: { title: "Lowest low" },
        ema: { title: "EMA" },
        tradeEntry: { title: "Entry" },
        tradeEntryB: { title: "Entry (alt)" },
        tradeTarget: { title: "Take profit" },
        tradeTargetB: { title: "Take profit (alt)" },
        stopA: { title: "Stop loss" },
        stopB: { title: "Stop loss (alt)" },
        buyDot: { title: "Buy signal" },
        sellDot: { title: "Sell signal" }
    },
    schemeStyles: {
        dark: {
            upper: lineStyle("#ffffff", 1),
            lower: lineStyle("#ffffff", 1),
            ema: lineStyle("#f97316", 2),
            tradeEntry: lineStyle(ENTRY_LINE_COLOR, 1),
            tradeEntryB: lineStyle(ENTRY_LINE_COLOR, 1),
            tradeTarget: lineStyle(TARGET_LINE_COLOR, 2),
            tradeTargetB: lineStyle(TARGET_LINE_COLOR, 2),
            stopA: lineStyle(STOP_LINE_COLOR, 2),
            stopB: lineStyle(STOP_LINE_COLOR, 2),
            buyDot: lineStyle(LONG_COLOR, 5),
            sellDot: lineStyle(SHORT_COLOR, 5)
        },
        light: {
            upper: lineStyle("#374151", 1),
            lower: lineStyle("#374151", 1),
            ema: lineStyle("#ea580c", 2),
            tradeEntry: lineStyle("#6b7280", 1),
            tradeEntryB: lineStyle("#6b7280", 1),
            tradeTarget: lineStyle("#1d4ed8", 2),
            tradeTargetB: lineStyle("#1d4ed8", 2),
            stopA: lineStyle("#ca8a04", 2),
            stopB: lineStyle("#ca8a04", 2),
            buyDot: lineStyle("#16a34a", 5),
            sellDot: lineStyle("#dc2626", 5)
        }
    },
    tags: ["Custom Indicators"]
};
if (plotter) exported.plotter = plotter;

module.exports = exported;
