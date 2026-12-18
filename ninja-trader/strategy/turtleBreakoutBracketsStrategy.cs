// ============================================================================
// Turtle Breakout Brackets Strategy — NinjaTrader 8 (NinjaScript strategy)
// ----------------------------------------------------------------------------
// TurtleBreakoutStrategy (ninja-trader/strategy/turtleBreakoutStrategy.cs) with
// optional $ brackets: take profit, stop loss and a break-even stop. With every
// bracket at 0 (the defaults) it trades exactly like TurtleBreakoutStrategy.
// NinjaTrader only: there is no Tradovate / TradingView counterpart.
//
// LONG ONLY
//   Window : new trades only from WindowStart (10:00 ET = 30 min after the New
//            York open) until SessionClose (16:00 ET), Monday to Friday.
//   Entry  : a candle inside the window trades above the UPPER LEVEL (highest
//            high of the previous N candles). Buy-stop order at that level,
//            re-sent every bar; a gap above it fills at the open.
//   Stop   : fixed for the whole trade, measured from the fill:
//              SlUsd > 0 -> fill - SlUsd (replaces the ATR stop)
//              SlUsd = 0 -> fill - AtrMult x ATR (Wilder ATR over AtrPeriod
//                           candles, through the previous closed candle)
//   Break-even (BeTriggerUsd > 0): once a CLOSED candle's high reaches
//            fill + BeTriggerUsd, the stop is raised to fill + BeOffsetUsd from
//            the next candle on. It only ever tightens the stop.
//   Target (TpUsd > 0): limit at fill + TpUsd.
//   Exit   : the LOWER LEVEL (lowest low of the previous M candles). The trade
//            exits at whichever of (stop, break-even stop, lower level) is
//            HIGHER, re-sent every bar. On the breakout candle only the fixed
//            stop (and the target) is live.
//   Session close: an open trade is closed at SessionClose (16:00 ET) and is
//            NOT re-opened when the market reopens. The signal resets, so the
//            next trade needs a fresh breakout inside the next window.
//
//   $ amounts are per TRADE (all contracts together), converted to price with
//   the instrument's own point value (ES 50, MES 5, NQ 20, MNQ 2 ...).
//
// HOW IT IS BUILT
//   The same state machine as TurtleBreakoutStrategy, plus the brackets, runs
//   on every closed bar (Calculate.OnBarClose; do not change it to
//   OnEachTick). Orders for the next bar come from that state:
//     flat, next bar in window -> stop loss (and target) in ticks, set before
//                                 the entry so they are measured from the
//                                 actual fill, then a buy stop at the upper level
//     in a trade               -> stop moved to max(fixed stop, break-even stop
//                                 once armed, lower level)
//     state flat but long      -> exit at market (session close, or the fill
//                                 engine kept the trade where the rules exit)
//     state long but flat      -> the entry did not fill / the bracket already
//                                 closed it: wait for the signal to end
//   The state machine estimates the fill as max(upper level, open); the
//   break-even and $ stop levels re-sent while in a trade come from that
//   estimate, which equals the real fill in a backtest unless the fill engine
//   slips.
//
// PLOTS: Upper level (teal), Lower level (orange), EMA (gold, display only - it
// does not filter trades), Active exit (red, while in a trade), Take profit
// (blue, while in a trade with TpUsd > 0), entry / exit dots (green / red).
// Each can be switched off in "4. Display".
//
// INSTALL
//   Copy this file to  Documents\NinjaTrader 8\bin\Custom\Strategies\
//   then open New > NinjaScript Editor and press F5 (compile).
//
// BACKTEST (New > Strategy Analyzer)
//   * Strategy: "TurtleBreakoutBracketsStrategy". Minute bars (1/5/15/30 min).
//   * Use the instrument's ETH trading hours ("CME US Index Futures ETH"). The
//     16:00 exit is a market order sent at the close of the candle ending at
//     16:00, so it fills at the next candle's open (CME index futures trade
//     until 17:00). On an RTH-only template that next candle is the next
//     morning.
//   * Keep "Exit on session close" OFF (default here): it would exit at the
//     session template's end, not at 16:00.
//   * Commission / slippage are 0 unless you set them in the Analyzer.
//
// DIFFERENCES vs the rules above
//   * Intrabar fills (breakout, stop and target on the same candle) use
//     NinjaTrader's backtest fill engine. Set "Order fill resolution" to High
//     (1 tick) for tick-accurate fills. The state machine (dots, active exit)
//     assumes the stop first on the breakout candle, and the extreme nearer
//     the open first on later candles that touch both stop and target.
//   * Stop orders fill on a touch; the rules need a strict break (> / <).
//   * Bar times: NinjaTrader stamps bars with their CLOSE time; the OPEN time
//     (used for the window) is derived for minute / second bars. Tick / range /
//     volume bars are not supported.
//   * No holiday calendar. On an early close the trade is closed at the first
//     candle after the session break.
// ============================================================================

#region Using declarations
using System;
using System.ComponentModel;
using System.ComponentModel.DataAnnotations;
using System.Windows.Media;
using NinjaTrader.Cbi;
using NinjaTrader.Data;
using NinjaTrader.Gui;
using NinjaTrader.NinjaScript;
using NinjaTrader.NinjaScript.DrawingTools;
using NinjaTrader.NinjaScript.Indicators;
#endregion

namespace NinjaTrader.NinjaScript.Strategies
{
    public class TurtleBreakoutBracketsStrategy : Strategy
    {
        private const string LongName = "Long";

        private MAX upper;      // highest high of the last N candles (incl. current)
        private MIN lower;      // lowest low of the last M candles (incl. current)
        private EMA ema;
        private TimeZoneInfo eastern;

        // Wilder ATR (simple average of the first AtrPeriod true ranges, then
        // Wilder smoothing) - inline so it matches TurtleBreakoutStrategy.
        private double atr;
        private double atrSum;
        private int atrCount;
        private double prevClose;

        // Signal state.
        private bool sigLong;
        private double entryPrice;  // estimated fill
        private double fixedStop;   // $ stop or ATR stop
        private double target;      // NaN = no take profit
        private bool beArmed;       // break-even stop live from the next candle
        private DateTime deadline;

        private Brush markBuyBrush;
        private Brush markSellBrush;

        protected override void OnStateChange()
        {
            if (State == State.SetDefaults)
            {
                Name = "TurtleBreakoutBracketsStrategy";
                Description = "Turtle Breakout with optional $ take profit, $ stop loss and break-even stop: long above the N-candle high, exit at the M-candle low; entries 10:00-16:00 ET, flat at 16:00 ET.";
                Calculate = Calculate.OnBarClose;
                EntriesPerDirection = 1;
                EntryHandling = EntryHandling.AllEntries;
                IsExitOnSessionCloseStrategy = false;   // the strategy closes at SessionClose itself
                IsFillLimitOnTouch = false;
                MaximumBarsLookBack = MaximumBarsLookBack.Infinite;   // periods up to 400
                OrderFillResolution = OrderFillResolution.Standard;
                Slippage = 0;
                StartBehavior = StartBehavior.WaitUntilFlat;
                TimeInForce = TimeInForce.Gtc;
                TraceOrders = false;
                RealtimeErrorHandling = RealtimeErrorHandling.StopCancelClose;
                StopTargetHandling = StopTargetHandling.PerEntryExecution;
                BarsRequiredToTrade = 21;
                IsInstantiatedOnEachOptimizationIteration = true;

                // ============================== CONFIG (defaults) ==============
                EntryPeriod = 20;
                ExitPeriod = 10;
                AtrPeriod = 20;
                AtrMult = 2;
                EmaPeriod = 20;          // display only
                Contracts = 1;
                TpUsd = 0;               // 0 = no take profit
                SlUsd = 0;               // 0 = ATR stop
                BeTriggerUsd = 0;        // 0 = no break-even
                BeOffsetUsd = 0;         // break-even stop = entry + this
                WindowStart = 1000;      // ET, HHMM: first candle open allowed to enter
                SessionClose = 1600;     // ET, HHMM: entries stop, open trade closed
                ShowLevels = true;
                ShowEma = true;
                ShowActiveExit = true;
                ShowTarget = true;
                ShowMarks = true;
                // ===============================================================

                AddPlot(new Stroke(MakeBrush(0x26, 0xA6, 0x9A), 2), PlotStyle.Line, "UpperLevel");
                AddPlot(new Stroke(MakeBrush(0xFF, 0x98, 0x00), 2), PlotStyle.Line, "LowerLevel");
                AddPlot(new Stroke(Brushes.Gold, 2), PlotStyle.Line, "EMA");
                AddPlot(new Stroke(MakeBrush(0xF2, 0x36, 0x45), 2), PlotStyle.Hash, "ActiveExit");
                AddPlot(new Stroke(Brushes.DodgerBlue, 2), PlotStyle.Hash, "TakeProfit");
            }
            else if (State == State.Configure)
            {
                BarsRequiredToTrade = Math.Max(Math.Max(EntryPeriod, ExitPeriod), AtrPeriod) + 1;
            }
            else if (State == State.DataLoaded)
            {
                upper = MAX(High, EntryPeriod);
                lower = MIN(Low, ExitPeriod);
                ema = EMA(Close, EmaPeriod);
                eastern = TimeZoneInfo.FindSystemTimeZoneById("Eastern Standard Time");
                markBuyBrush = MakeBrush(0x00, 0xE6, 0x76);
                markSellBrush = MakeBrush(0xF2, 0x36, 0x45);

                atr = double.NaN;
                atrSum = 0;
                atrCount = 0;
                prevClose = double.NaN;
                sigLong = false;
                entryPrice = double.NaN;
                fixedStop = double.NaN;
                target = double.NaN;
                beArmed = false;
                deadline = DateTime.MaxValue;
            }
        }

        protected override void OnBarUpdate()
        {
            if (BarsInProgress != 0)
                return;

            // Levels from the previous N / M candles (not including this one).
            double entryLevel = CurrentBar >= EntryPeriod ? upper[1] : double.NaN;
            double exitLevel = CurrentBar >= ExitPeriod ? lower[1] : double.NaN;
            double prevAtr = atr;   // ATR through the previous candle
            FoldAtr();

            if (ShowEma)
                Values[2][0] = ema[0];
            if (ShowLevels)
            {
                if (!double.IsNaN(entryLevel)) Values[0][0] = entryLevel;
                if (!double.IsNaN(exitLevel)) Values[1][0] = exitLevel;
            }

            bool ready = !double.IsNaN(entryLevel) && !double.IsNaN(exitLevel) && !double.IsNaN(prevAtr);
            double entryMark = double.NaN;
            double exitMark = double.NaN;
            bool sessionExit = false;

            if (ready)
            {
                DateTime openEt = ToEastern(BarOpenTime());
                DateTime endEt = ToEastern(Time[0]);
                bool wasLong = sigLong;

                if (wasLong && openEt >= deadline)
                {
                    // Missed the scheduled close (session break / gap): out at the open.
                    exitMark = Open[0];
                    sigLong = false;
                    sessionExit = true;
                }
                else if (wasLong)
                {
                    double level = StopLevel(exitLevel);
                    bool hitStop = Low[0] < level;
                    bool hitTarget = !double.IsNaN(target) && High[0] > target;
                    if (hitStop && hitTarget)
                    {
                        // Both touched: the extreme nearer the open comes first.
                        if (Open[0] - Low[0] <= High[0] - Open[0])
                            hitTarget = false;
                        else
                            hitStop = false;
                    }
                    if (hitStop)
                    {
                        exitMark = Math.Min(Open[0], level);
                        sigLong = false;
                    }
                    else if (hitTarget)
                    {
                        exitMark = Math.Max(Open[0], target);
                        sigLong = false;
                    }
                }
                else if (InWindow(openEt) && High[0] > entryLevel)
                {
                    double fill = Math.Max(entryLevel, Open[0]);
                    entryMark = fill;
                    entryPrice = fill;
                    fixedStop = fill - StopDistance(prevAtr);
                    target = TpUsd > 0 ? fill + UsdToPoints(TpUsd) : double.NaN;
                    beArmed = false;
                    sigLong = true;
                    deadline = openEt.Date.AddHours(SessionClose / 100).AddMinutes(SessionClose % 100);
                    if (Low[0] < fixedStop)
                    {
                        exitMark = fixedStop;
                        sigLong = false;
                    }
                    else if (!double.IsNaN(target) && High[0] > target)
                    {
                        exitMark = target;
                        sigLong = false;
                    }
                }

                // Break-even: armed by this candle's high, live from the next candle.
                if (sigLong && !beArmed && BeTriggerUsd > 0 && High[0] >= entryPrice + UsdToPoints(BeTriggerUsd))
                    beArmed = true;

                // Scheduled close at the end of the candle that reaches SessionClose.
                if (sigLong && endEt >= deadline)
                {
                    exitMark = Close[0];
                    sigLong = false;
                    sessionExit = true;
                }
            }

            if (sigLong && ShowActiveExit)
                Values[3][0] = StopLevel(exitLevel);
            if (sigLong && ShowTarget && !double.IsNaN(target))
                Values[4][0] = target;
            if (ShowMarks && !double.IsNaN(entryMark))
                Draw.Dot(this, "TBBentry" + CurrentBar, false, 0, entryMark, markBuyBrush);
            if (ShowMarks && !double.IsNaN(exitMark))
                Draw.Dot(this, "TBBexit" + CurrentBar, false, 0, exitMark, markSellBrush);

            ManageOrders(sessionExit);
        }

        // Orders for the NEXT bar, from the state after this bar.
        private void ManageOrders(bool sessionExit)
        {
            bool isLong = Position.MarketPosition == MarketPosition.Long;

            if (isLong && !sigLong)
            {
                ExitLong(sessionExit ? "Session close" : "Exit", LongName);
                return;
            }

            if (sigLong)
            {
                // In a trade: exit at max(fixed stop, break-even, next lower
                // level); the target set before the entry stays. If the entry
                // never filled, wait for the signal to end.
                if (isLong)
                    SetStopLoss(LongName, CalculationMode.Price, StopLevel(lower[0]), false);
                return;
            }

            if (CurrentBar < Math.Max(EntryPeriod, ExitPeriod) || double.IsNaN(atr))
                return;

            // Time-based bars: the next candle opens when this one closes.
            if (!InWindow(ToEastern(Time[0])))
                return;

            double level = upper[0];
            SetStopLoss(LongName, CalculationMode.Ticks, StopDistance(atr) / TickSize, false);
            if (TpUsd > 0)
                SetProfitTarget(LongName, CalculationMode.Ticks, UsdToPoints(TpUsd) / TickSize);
            if (State == State.Realtime && GetCurrentAsk() >= level)
                EnterLong(Contracts, LongName);   // already above: a buy stop would be rejected
            else
                EnterLongStopMarket(Contracts, level, LongName);
        }

        // Distance from the fill to the fixed stop: $ stop, else ATR stop.
        private double StopDistance(double atrValue)
        {
            return SlUsd > 0 ? UsdToPoints(SlUsd) : AtrMult * atrValue;
        }

        // Live exit: the highest of the fixed stop, the armed break-even stop
        // and the lower level.
        private double StopLevel(double exitLevel)
        {
            double level = Math.Max(fixedStop, exitLevel);
            if (beArmed)
                level = Math.Max(level, entryPrice + UsdToPoints(BeOffsetUsd));
            return level;
        }

        // $ per trade (all contracts) -> price points.
        private double UsdToPoints(double usd)
        {
            return usd / (Instrument.MasterInstrument.PointValue * Contracts);
        }

        private void FoldAtr()
        {
            double tr = double.IsNaN(prevClose)
                ? High[0] - Low[0]
                : Math.Max(High[0] - Low[0], Math.Max(Math.Abs(High[0] - prevClose), Math.Abs(Low[0] - prevClose)));
            if (double.IsNaN(atr))
            {
                atrSum += tr;
                atrCount++;
                if (atrCount == AtrPeriod)
                    atr = atrSum / AtrPeriod;
            }
            else
            {
                atr = (atr * (AtrPeriod - 1) + tr) / AtrPeriod;
            }
            prevClose = Close[0];
        }

        // Monday-Friday, candle open in [WindowStart, SessionClose).
        private bool InWindow(DateTime et)
        {
            if (et.DayOfWeek == DayOfWeek.Saturday || et.DayOfWeek == DayOfWeek.Sunday)
                return false;
            int hhmm = et.Hour * 100 + et.Minute;
            return hhmm >= WindowStart && hhmm < SessionClose;
        }

        // Bar OPEN time (NinjaTrader timestamps bars at their close).
        private DateTime BarOpenTime()
        {
            switch (BarsPeriod.BarsPeriodType)
            {
                case BarsPeriodType.Minute: return Time[0].AddMinutes(-BarsPeriod.Value);
                case BarsPeriodType.Second: return Time[0].AddSeconds(-BarsPeriod.Value);
                default: return Time[0];
            }
        }

        private DateTime ToEastern(DateTime t)
        {
            return TimeZoneInfo.ConvertTime(DateTime.SpecifyKind(t, DateTimeKind.Unspecified),
                NinjaTrader.Core.Globals.GeneralOptions.TimeZoneInfo, eastern);
        }

        private static Brush MakeBrush(byte r, byte g, byte b)
        {
            SolidColorBrush brush = new SolidColorBrush(Color.FromRgb(r, g, b));
            brush.Freeze();
            return brush;
        }

        #region Properties
        [NinjaScriptProperty, Range(2, 400)]
        [Display(Name = "Entry period N (candles, upper level)", GroupName = "1. Setup", Order = 1)]
        public int EntryPeriod { get; set; }

        [NinjaScriptProperty, Range(2, 400)]
        [Display(Name = "Exit period M (candles, lower level)", GroupName = "1. Setup", Order = 2)]
        public int ExitPeriod { get; set; }

        [NinjaScriptProperty, Range(2, int.MaxValue)]
        [Display(Name = "ATR period (candles)", GroupName = "1. Setup", Order = 3)]
        public int AtrPeriod { get; set; }

        [NinjaScriptProperty, Range(0.5, 20)]
        [Display(Name = "ATR multiplier (stop, when $ stop is 0)", GroupName = "1. Setup", Order = 4)]
        public double AtrMult { get; set; }

        [NinjaScriptProperty, Range(1, int.MaxValue)]
        [Display(Name = "Contracts", GroupName = "1. Setup", Order = 5)]
        public int Contracts { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Take profit ($ per trade, 0 = off)", GroupName = "2. Brackets", Order = 1)]
        public double TpUsd { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Stop loss ($ per trade, 0 = ATR stop)", GroupName = "2. Brackets", Order = 2)]
        public double SlUsd { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Break-even trigger ($ profit, 0 = off)", GroupName = "2. Brackets", Order = 3)]
        public double BeTriggerUsd { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Break-even stop = entry + ($)", GroupName = "2. Brackets", Order = 4)]
        public double BeOffsetUsd { get; set; }

        [NinjaScriptProperty, Range(0, 2359)]
        [Display(Name = "Entries from (ET, HHMM)", GroupName = "3. Session", Order = 1)]
        public int WindowStart { get; set; }

        [NinjaScriptProperty, Range(0, 2359)]
        [Display(Name = "Session close: no entries, flatten (ET, HHMM)", GroupName = "3. Session", Order = 2)]
        public int SessionClose { get; set; }

        [NinjaScriptProperty, Range(1, int.MaxValue)]
        [Display(Name = "EMA period (display only)", GroupName = "4. Display", Order = 1)]
        public int EmaPeriod { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Plot upper / lower level", GroupName = "4. Display", Order = 2)]
        public bool ShowLevels { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Plot EMA", GroupName = "4. Display", Order = 3)]
        public bool ShowEma { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Plot active exit", GroupName = "4. Display", Order = 4)]
        public bool ShowActiveExit { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Plot take profit", GroupName = "4. Display", Order = 5)]
        public bool ShowTarget { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Entry / exit dots", GroupName = "4. Display", Order = 6)]
        public bool ShowMarks { get; set; }
        #endregion
    }
}
