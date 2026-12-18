// ============================================================================
// 20-Range Reversal Strategy — NinjaTrader 8 (NinjaScript strategy)
// ----------------------------------------------------------------------------
// Port of trading-view/strategy/rangeReversalStrategy.pine (and of the
// Tradovate simulation indicators/strategy/rangeReversalStrategy.js). This is a
// real NinjaScript strategy: it places orders, so the Strategy Analyzer can
// backtest and optimize it, and it can run on a sim / live account.
//
// BUY
//   1. Signal candle A closes BELOW the EMA, trades below the lower range line
//      (lowest low of the N candles BEFORE it) and closes RED.
//   2. The NEXT candle B closes GREEN and back above that line.
//   -> Long at the open of the bar after B (Calculate.OnBarClose).
// SELL is the mirror: A closes above the EMA, pokes above the upper line and
// closes GREEN; B closes RED back below it.
//
// EXITS ($ amounts are per trade = all contracts, converted to price with the
// instrument's own point value, so ES / MES / NQ / MNQ need no table here)
//   * Stop   = SlUsd from B's CLOSE, or (SlUsd = 0) the LOW/HIGH of candle B
//              (StopAtCandle) or the broken range line.
//   * Target = TpUsd from the fill.
//   * Break-even: once a CLOSED bar reaches BeTriggerUsd of profit the stop
//     moves to entry +/- BeOffsetUsd, from the next bar on. Only tightens.
//   * Window end: the trade is closed at the next open after the entry window.
//   * Daily loss limit (trading day rolls at 18:00 ET): flatten and stop
//     entering until the next trading day. Equity includes open P&L.
//   * An opposite signal reverses the position; a same-side signal while
//     already in that position is ignored (the stop is not reset).
//
// FILTERS: entry window (default 10:00-16:00 ET), ATR below a max value,
// long/short toggles.
//
// INSTALL
//   Copy this file to  Documents\NinjaTrader 8\bin\Custom\Strategies\
//   then open New > NinjaScript Editor and press F5 (compile). Or in the
//   NinjaScript Editor: right-click Strategies > New Strategy, replace the
//   generated code with this file, and compile.
//
// BACKTEST (New > Strategy Analyzer)
//   * Strategy: "RangeReversalStrategy". Instrument e.g. NQ 03-27 / MNQ.
//   * Use the instrument's ETH trading hours ("CME US Index Futures ETH") so
//     the 18:00 ET daily-loss reset and the ET window see every bar, like Pine.
//   * Turn OFF "Exit on session close" if your template turns it on; the
//     strategy defaults it to off to match the Pine version.
//   * Commission / slippage are 0 unless you set them in the Analyzer.
//
// DIFFERENCES vs TradingView
//   * Intrabar fills (stop vs target on the same bar) use NinjaTrader's own
//     backtest fill engine, not TradingView's open->nearer-extreme rule. Set
//     "Order fill resolution" to High (1 tick) for tick-accurate fills.
//   * Bar times: NinjaTrader stamps bars with their CLOSE time; the bar OPEN
//     time (used for the entry window and trading-day key, like Pine's `time`)
//     is derived for minute / second bars. On tick / range / volume bars the
//     close time is used.
//   * Signal alerts (Alert window + sound) fire only in real time.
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
    public class RangeReversalStrategy : Strategy
    {
        private const int TradeDayRollMinutes = 18 * 60;   // daily-loss day starts 18:00 ET

        private EMA ema;
        private ATR atr;
        private MAX upper;      // highest high of the last N candles (incl. current)
        private MIN lower;      // lowest low of the last N candles (incl. current)
        private TimeZoneInfo eastern;

        private double longSL = double.NaN;
        private double shortSL = double.NaN;
        private DateTime curDay = DateTime.MinValue;
        private double dayStartEq;

        // Trade-level plots: keep drawing on the bar the trade exits.
        private double slLine = double.NaN;
        private double tpLine = double.NaN;
        private bool wasInTrade;

        protected override void OnStateChange()
        {
            if (State == State.SetDefaults)
            {
                Name = "RangeReversalStrategy";
                Description = "20-Range Reversal: candle A sweeps the prior-N range against the EMA side, candle B reclaims it; $ stop / target, break-even, ET entry window, ATR filter, daily loss limit.";
                Calculate = Calculate.OnBarClose;
                EntriesPerDirection = 1;
                EntryHandling = EntryHandling.AllEntries;
                IsExitOnSessionCloseStrategy = false;   // Pine has no session-close exit
                IsFillLimitOnTouch = false;
                MaximumBarsLookBack = MaximumBarsLookBack.TwoHundredFiftySix;
                OrderFillResolution = OrderFillResolution.Standard;
                Slippage = 0;
                StartBehavior = StartBehavior.WaitUntilFlat;
                TimeInForce = TimeInForce.Gtc;
                TraceOrders = false;
                RealtimeErrorHandling = RealtimeErrorHandling.StopCancelClose;
                StopTargetHandling = StopTargetHandling.PerEntryExecution;
                BarsRequiredToTrade = 22;
                IsInstantiatedOnEachOptimizationIteration = true;

                // ============================== CONFIG (defaults) ==============
                RangeLen = 20;
                EmaLen = 20;
                Contracts = 1;
                TpUsd = 200;
                SlUsd = 200;            // 0 = candle / range-line stop
                StopAtCandle = false;   // when SlUsd = 0: candle B low/high (off = range line)
                BeTriggerUsd = 50;
                BeOffsetUsd = 10;
                UseAtrFilter = true;
                AtrLen = 14;
                MaxAtr = 30;            // price points
                UseWindow = true;
                WindowStart = 1000;     // ET, HHMM (inclusive)
                WindowEnd = 1600;       // ET, HHMM (exclusive)
                CloseAtEnd = true;
                UseDayLimit = true;
                MaxDayLoss = 400;
                AllowLong = true;
                AllowShort = true;
                ShowRange = true;
                UseAlerts = true;
                // ===============================================================

                AddPlot(new Stroke(Brushes.White, 1), PlotStyle.Line, "HighestHigh");
                AddPlot(new Stroke(Brushes.White, 1), PlotStyle.Line, "LowestLow");
                AddPlot(new Stroke(Brushes.Orange, 2), PlotStyle.Line, "EMA");
                AddPlot(new Stroke(Brushes.Gold, 2), PlotStyle.Hash, "StopLoss");
                AddPlot(new Stroke(Brushes.DodgerBlue, 2), PlotStyle.Hash, "TakeProfit");
            }
            else if (State == State.Configure)
            {
                BarsRequiredToTrade = Math.Max(RangeLen, EmaLen) + 2;
            }
            else if (State == State.DataLoaded)
            {
                ema = EMA(Close, EmaLen);
                atr = ATR(AtrLen);
                upper = MAX(High, RangeLen);
                lower = MIN(Low, RangeLen);
                eastern = TimeZoneInfo.FindSystemTimeZoneById("Eastern Standard Time");

                longSL = double.NaN;
                shortSL = double.NaN;
                curDay = DateTime.MinValue;
                dayStartEq = 0;
                slLine = double.NaN;
                tpLine = double.NaN;
                wasInTrade = false;
            }
        }

        protected override void OnBarUpdate()
        {
            if (ShowRange && CurrentBar + 1 >= RangeLen)
            {
                Values[0][0] = upper[0];
                Values[1][0] = lower[0];
            }
            if (ShowRange)
                Values[2][0] = ema[0];

            if (CurrentBar < Math.Max(RangeLen, 2) + 1)
                return;

            double pv = Instrument.MasterInstrument.PointValue;

            // -------- Signals ------------------------------------------------
            // Range lines as seen by candle A (bar 1) = the N candles before it.
            double lowerLineA = lower[2];
            double upperLineA = upper[2];

            bool longSetupA  = Close[1] < ema[1] && Low[1] < lowerLineA && Close[1] < Open[1];
            bool shortSetupA = Close[1] > ema[1] && High[1] > upperLineA && Close[1] > Open[1];
            bool longSignal  = longSetupA && Close[0] > Open[0] && Close[0] > lowerLineA;
            bool shortSignal = shortSetupA && Close[0] < Open[0] && Close[0] < upperLineA;

            // -------- Time (ET), trading day, daily loss limit ---------------
            DateTime openEt = ToEastern(BarOpenTime());
            DateTime dayKey = openEt.AddMinutes(24 * 60 - TradeDayRollMinutes).Date;   // rolls at 18:00 ET

            double equity = SystemPerformance.AllTrades.TradesPerformance.Currency.CumProfit
                          + Position.GetUnrealizedProfitLoss(PerformanceUnit.Currency, Close[0]);
            if (dayKey != curDay)
            {
                curDay = dayKey;
                dayStartEq = equity;
            }
            bool lossHit = UseDayLimit && equity - dayStartEq <= -MaxDayLoss;

            int hhmm = openEt.Hour * 100 + openEt.Minute;
            bool inWindow = !UseWindow || (hhmm >= WindowStart && hhmm < WindowEnd);
            bool atrOk = !UseAtrFilter || atr[0] < MaxAtr;
            bool canEnter = inWindow && !lossHit && atrOk;

            // Daily loss limit reached / window over: flatten at the next open.
            if (lossHit)
                FlattenAll("Daily loss limit");
            else if (UseWindow && CloseAtEnd && !inWindow)
                FlattenAll("Window end");

            int qty = Contracts;
            double tpTicks = TpUsd / (pv * qty) / TickSize;
            double slDist = SlUsd / (pv * qty);

            // -------- Long ----------------------------------------------------
            if (canEnter && AllowLong && longSignal && Position.MarketPosition != MarketPosition.Long)
            {
                longSL = SlUsd > 0 ? Close[0] - slDist : (StopAtCandle ? Low[0] : lowerLineA);
                SetStopLoss("Long", CalculationMode.Price, longSL, false);
                SetProfitTarget("Long", CalculationMode.Ticks, tpTicks);
                EnterLong(qty, "Long");
                SignalAlert("LONG", longSL, Close[0] + tpTicks * TickSize);
            }
            else if (Position.MarketPosition == MarketPosition.Long)
            {
                double posQty = Position.Quantity;
                double entryPx = Position.AveragePrice;
                if (High[0] >= entryPx + BeTriggerUsd / (pv * posQty))
                {
                    double be = entryPx + BeOffsetUsd / (pv * posQty);
                    if (double.IsNaN(longSL) || be > longSL)
                    {
                        longSL = be;
                        SetStopLoss("Long", CalculationMode.Price, longSL, false);
                    }
                }
            }

            // -------- Short ---------------------------------------------------
            if (canEnter && AllowShort && shortSignal && Position.MarketPosition != MarketPosition.Short)
            {
                shortSL = SlUsd > 0 ? Close[0] + slDist : (StopAtCandle ? High[0] : upperLineA);
                SetStopLoss("Short", CalculationMode.Price, shortSL, false);
                SetProfitTarget("Short", CalculationMode.Ticks, tpTicks);
                EnterShort(qty, "Short");
                SignalAlert("SHORT", shortSL, Close[0] - tpTicks * TickSize);
            }
            else if (Position.MarketPosition == MarketPosition.Short)
            {
                double posQty = Position.Quantity;
                double entryPx = Position.AveragePrice;
                if (Low[0] <= entryPx - BeTriggerUsd / (pv * posQty))
                {
                    double be = entryPx - BeOffsetUsd / (pv * posQty);
                    if (double.IsNaN(shortSL) || be < shortSL)
                    {
                        shortSL = be;
                        SetStopLoss("Short", CalculationMode.Price, shortSL, false);
                    }
                }
            }

            // -------- Signal marks + trade-level plots -----------------------
            if (longSignal)
                Draw.ArrowUp(this, "RRlong" + CurrentBar, false, 0, Low[0] - 2 * TickSize, Brushes.Lime);
            if (shortSignal)
                Draw.ArrowDown(this, "RRshort" + CurrentBar, false, 0, High[0] + 2 * TickSize, Brushes.Red);

            bool inTrade = Position.MarketPosition != MarketPosition.Flat;
            if (inTrade)
            {
                double tpDist = TpUsd / (pv * Position.Quantity);
                bool isLong = Position.MarketPosition == MarketPosition.Long;
                slLine = isLong ? longSL : shortSL;
                tpLine = Position.AveragePrice + (isLong ? tpDist : -tpDist);
            }
            if ((inTrade || wasInTrade) && !double.IsNaN(slLine))
            {
                Values[3][0] = slLine;
                Values[4][0] = tpLine;
            }
            wasInTrade = inTrade;
        }

        private void FlattenAll(string reason)
        {
            if (Position.MarketPosition == MarketPosition.Long)
                ExitLong(reason, "Long");
            else if (Position.MarketPosition == MarketPosition.Short)
                ExitShort(reason, "Short");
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

        private void SignalAlert(string side, double sl, double tp)
        {
            if (!UseAlerts || State != State.Realtime)
                return;
            string msg = string.Format("20-Range {0} {1} @ {2} | SL {3} | TP ~{4} | entry at next open",
                side, Instrument.FullName,
                Instrument.MasterInstrument.FormatPrice(Close[0]),
                Instrument.MasterInstrument.FormatPrice(sl),
                Instrument.MasterInstrument.FormatPrice(tp));
            Alert("RRsignal" + CurrentBar, Priority.High, msg,
                NinjaTrader.Core.Globals.InstallDir + @"\sounds\Alert1.wav", 10,
                Brushes.Black, Brushes.Yellow);
        }

        #region Properties
        [NinjaScriptProperty, Range(2, int.MaxValue)]
        [Display(Name = "Range period (candles)", GroupName = "1. Setup", Order = 1)]
        public int RangeLen { get; set; }

        [NinjaScriptProperty, Range(1, int.MaxValue)]
        [Display(Name = "EMA period", GroupName = "1. Setup", Order = 2)]
        public int EmaLen { get; set; }

        [NinjaScriptProperty, Range(1, int.MaxValue)]
        [Display(Name = "Contracts", GroupName = "1. Setup", Order = 3)]
        public int Contracts { get; set; }

        [NinjaScriptProperty, Range(1, double.MaxValue)]
        [Display(Name = "Take profit ($ per trade)", GroupName = "2. Exits", Order = 1)]
        public double TpUsd { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Stop loss ($ from candle B close, 0 = candle/range stop)", GroupName = "2. Exits", Order = 2)]
        public double SlUsd { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Stop at candle B low/high (off = range line), when $ stop is 0", GroupName = "2. Exits", Order = 3)]
        public bool StopAtCandle { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Break-even trigger ($ profit)", GroupName = "2. Exits", Order = 4)]
        public double BeTriggerUsd { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Break-even stop = entry +/- ($)", GroupName = "2. Exits", Order = 5)]
        public double BeOffsetUsd { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Only enter when ATR is below max", GroupName = "3. Filters", Order = 1)]
        public bool UseAtrFilter { get; set; }

        [NinjaScriptProperty, Range(1, int.MaxValue)]
        [Display(Name = "ATR period", GroupName = "3. Filters", Order = 2)]
        public int AtrLen { get; set; }

        [NinjaScriptProperty, Range(0, double.MaxValue)]
        [Display(Name = "Max ATR (price points)", GroupName = "3. Filters", Order = 3)]
        public double MaxAtr { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Only enter in the time window", GroupName = "3. Filters", Order = 4)]
        public bool UseWindow { get; set; }

        [NinjaScriptProperty, Range(0, 2359)]
        [Display(Name = "Window start (ET, HHMM)", GroupName = "3. Filters", Order = 5)]
        public int WindowStart { get; set; }

        [NinjaScriptProperty, Range(0, 2400)]
        [Display(Name = "Window end (ET, HHMM)", GroupName = "3. Filters", Order = 6)]
        public int WindowEnd { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Close open trade when the window ends", GroupName = "3. Filters", Order = 7)]
        public bool CloseAtEnd { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Max daily loss", GroupName = "3. Filters", Order = 8)]
        public bool UseDayLimit { get; set; }

        [NinjaScriptProperty, Range(1, double.MaxValue)]
        [Display(Name = "Max loss per day ($)", GroupName = "3. Filters", Order = 9)]
        public double MaxDayLoss { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Allow longs", GroupName = "3. Filters", Order = 10)]
        public bool AllowLong { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Allow shorts", GroupName = "3. Filters", Order = 11)]
        public bool AllowShort { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Plot range + EMA", GroupName = "4. Display", Order = 1)]
        public bool ShowRange { get; set; }

        [NinjaScriptProperty]
        [Display(Name = "Signal alerts (real time)", GroupName = "4. Display", Order = 2)]
        public bool UseAlerts { get; set; }
        #endregion
    }
}
