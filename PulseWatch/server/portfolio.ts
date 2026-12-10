import { db } from "./db.ts";

export type Lot = {
  id: number; symbol: string; type: "BUY" | "SELL"; shares: number; price: number; commission: number;
  traded_at: string; notes: string; source: string;
};

export type Position = {
  symbol: string;
  shares: number;
  avgCost: number;
  costBasis: number;
  realized: number;
  firstBuy: string | null;
  lastTrade: string | null;
  lots: number;
};

const EPS = 1e-9;

/** Average-cost method (what most broker apps, incl. My Stocks Portfolio default, show). */
export function computePosition(symbol: string, lots: Lot[]): Position {
  let shares = 0; let cost = 0; let realized = 0;
  let firstBuy: string | null = null; let lastTrade: string | null = null;
  const sorted = [...lots].sort((a, b) => a.traded_at.localeCompare(b.traded_at) || a.id - b.id);
  for (const lot of sorted) {
    lastTrade = lot.traded_at;
    if (lot.type === "BUY") {
      if (shares < EPS) firstBuy = lot.traded_at;
      shares += lot.shares; cost += lot.shares * lot.price + lot.commission;
    } else {
      const qty = Math.min(lot.shares, shares);
      const avg = shares > EPS ? cost / shares : 0;
      realized += qty * (lot.price - avg) - lot.commission;
      cost -= qty * avg; shares -= qty;
      if (shares < EPS) { shares = 0; cost = 0; }
    }
  }
  return { symbol, shares, avgCost: shares > EPS ? cost / shares : 0, costBasis: cost, realized, firstBuy, lastTrade, lots: lots.length };
}

export function allLots(): Lot[] {
  return db.prepare("SELECT id, symbol, type, shares, price, commission, traded_at, notes, source FROM lots ORDER BY traded_at, id").all() as Lot[];
}

export function positionsBySymbol() {
  const grouped = new Map<string, Lot[]>();
  for (const lot of allLots()) grouped.set(lot.symbol, [...(grouped.get(lot.symbol) || []), lot]);
  const result = new Map<string, Position>();
  for (const [symbol, lots] of grouped) result.set(symbol, computePosition(symbol, lots));
  return result;
}

// ───────────────────────────── Technicals ─────────────────────────────

export type Technicals = {
  sma20?: number; sma50?: number; sma200?: number; rsi14?: number;
  high52?: number; low52?: number;
  perf: Partial<Record<"1W" | "1M" | "3M" | "6M" | "YTD" | "1Y", number>>;
  volatility30?: number;
  signal: number;
  reasons: string[];
  sparkline: number[];
};

const avg = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

function rsi(values: number[], period = 14) {
  if (values.length < period + 1) return undefined;
  // Wilder's smoothing
  let gain = 0; let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const change = values[i] - values[i - 1];
    if (change >= 0) gain += change; else loss -= change;
  }
  gain /= period; loss /= period;
  for (let i = period + 1; i < values.length; i += 1) {
    const change = values[i] - values[i - 1];
    gain = (gain * (period - 1) + Math.max(change, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-change, 0)) / period;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

export function technicals(bars: Array<{ date: string; c: number; h?: number | null; l?: number | null }>, livePrice?: number): Technicals {
  const closes = bars.map(bar => bar.c);
  const today = new Date().toISOString().slice(0, 10);
  if (livePrice && bars.length && bars.at(-1)!.date !== today) closes.push(livePrice);
  else if (livePrice && closes.length) closes[closes.length - 1] = livePrice;
  const price = closes.at(-1);
  const result: Technicals = { perf: {}, signal: 0, reasons: [], sparkline: closes.slice(-30) };
  if (!price) return result;
  const last = (n: number) => closes.slice(-n);
  if (closes.length >= 20) result.sma20 = avg(last(20));
  if (closes.length >= 50) result.sma50 = avg(last(50));
  if (closes.length >= 200) result.sma200 = avg(last(200));
  result.rsi14 = rsi(last(250));
  const yearBars = bars.slice(-252);
  if (yearBars.length) {
    result.high52 = Math.max(...yearBars.map(bar => bar.h ?? bar.c), price);
    result.low52 = Math.min(...yearBars.map(bar => bar.l ?? bar.c), price);
  }
  const back = (n: number) => (closes.length > n ? closes[closes.length - 1 - n] : undefined);
  const pct = (base?: number) => (base ? (price / base - 1) * 100 : undefined);
  const perf = { "1W": pct(back(5)), "1M": pct(back(21)), "3M": pct(back(63)), "6M": pct(back(126)), "1Y": pct(back(252)) };
  const yearStart = bars.find(bar => bar.date >= `${today.slice(0, 4)}-01-01`);
  const ytdBase = yearStart ? bars[Math.max(0, bars.indexOf(yearStart) - 1)].c : undefined;
  result.perf = Object.fromEntries(Object.entries({ ...perf, YTD: pct(ytdBase) }).filter(([, value]) => value !== undefined)) as Technicals["perf"];
  if (closes.length >= 31) {
    const returns = last(31).slice(1).map((value, index) => Math.log(value / last(31)[index]));
    const mean = avg(returns);
    result.volatility30 = Math.sqrt(avg(returns.map(value => (value - mean) ** 2))) * Math.sqrt(252) * 100;
  }

  // Simple, explainable technical score in [-5, 5]
  let score = 0;
  if (result.rsi14 !== undefined) {
    if (result.rsi14 <= 30) { score += 2; result.reasons.push(`RSI ${result.rsi14.toFixed(0)} — oversold`); }
    else if (result.rsi14 >= 70) { score -= 2; result.reasons.push(`RSI ${result.rsi14.toFixed(0)} — overbought`); }
    else result.reasons.push(`RSI ${result.rsi14.toFixed(0)} — neutral`);
  }
  if (result.sma50 && result.sma200) {
    if (result.sma50 > result.sma200) { score += 1; result.reasons.push("50-day above 200-day (uptrend)"); }
    else { score -= 1; result.reasons.push("50-day below 200-day (downtrend)"); }
  }
  if (result.sma20) {
    const gap = (price / result.sma20 - 1) * 100;
    if (gap < -6) { score += 1; result.reasons.push(`${Math.abs(gap).toFixed(1)}% below 20-day average`); }
    else if (gap > 8) { score -= 1; result.reasons.push(`${gap.toFixed(1)}% stretched above 20-day average`); }
  }
  if (result.high52 && result.low52 && result.high52 > result.low52) {
    const position = (price - result.low52) / (result.high52 - result.low52);
    if (position < 0.15) { score += 1; result.reasons.push("Near 52-week low"); }
    else if (position > 0.95) { score -= 1; result.reasons.push("Near 52-week high"); }
  }
  result.signal = Math.max(-5, Math.min(5, score));
  return result;
}

export function barsFor(symbol: string, limit = 400) {
  const rows = db.prepare("SELECT date, o, h, l, c, v FROM daily_bars WHERE symbol = ? ORDER BY date DESC LIMIT ?").all(symbol, limit) as Array<{ date: string; o: number; h: number; l: number; c: number; v: number }>;
  return rows.reverse();
}

// ─────────────────────── Portfolio history (reconstructed) ───────────────────────

export type HistoryPoint = { date: string; value: number; cost: number; pnl: number; pnlPct: number; dayChange: number };

/**
 * Rebuilds the daily portfolio value from the lot ledger and stored daily closes.
 * Symbols with missing bars on a date carry forward their last close (or cost if never priced).
 */
export function portfolioHistory(fromDate?: string): { points: HistoryPoint[]; missing: string[] } {
  const lots = allLots();
  if (!lots.length) return { points: [], missing: [] };
  const symbols = [...new Set(lots.map(lot => lot.symbol))];
  const start = lots[0].traded_at.slice(0, 10);
  const bars = db.prepare(`SELECT symbol, date, c FROM daily_bars WHERE symbol IN (${symbols.map(() => "?").join(",")}) AND date >= ? ORDER BY date`).all(...symbols, start) as Array<{ symbol: string; date: string; c: number }>;
  const closes = new Map<string, Map<string, number>>();
  const dates = new Set<string>();
  for (const bar of bars) {
    if (!closes.has(bar.symbol)) closes.set(bar.symbol, new Map());
    closes.get(bar.symbol)!.set(bar.date, bar.c);
    dates.add(bar.date);
  }
  const missing = symbols.filter(symbol => !closes.has(symbol));
  const sortedDates = [...dates].sort();
  const state = new Map<string, { shares: number; cost: number; last?: number }>();
  let lotIndex = 0;
  const points: HistoryPoint[] = [];
  let previousValue: number | null = null;
  let previousCost = 0;
  for (const date of sortedDates) {
    while (lotIndex < lots.length && lots[lotIndex].traded_at.slice(0, 10) <= date) {
      const lot = lots[lotIndex++];
      const entry = state.get(lot.symbol) || { shares: 0, cost: 0 };
      if (lot.type === "BUY") { entry.shares += lot.shares; entry.cost += lot.shares * lot.price + lot.commission; entry.last ??= lot.price; }
      else {
        const qty = Math.min(lot.shares, entry.shares);
        const average = entry.shares > EPS ? entry.cost / entry.shares : 0;
        entry.cost -= qty * average; entry.shares -= qty;
      }
      state.set(lot.symbol, entry);
    }
    let value = 0; let cost = 0;
    for (const [symbol, entry] of state) {
      if (entry.shares < EPS) continue;
      const close = closes.get(symbol)?.get(date);
      if (close !== undefined) entry.last = close;
      value += entry.shares * (entry.last ?? entry.cost / entry.shares);
      cost += entry.cost;
    }
    if (cost <= 0) continue;
    // day change excludes cash flows (new buys/sells) so it reflects market movement only
    const dayChange: number = previousValue === null ? 0 : (value - previousValue) - (cost - previousCost);
    previousValue = value; previousCost = cost;
    if (!fromDate || date >= fromDate) points.push({ date, value, cost, pnl: value - cost, pnlPct: (value / cost - 1) * 100, dayChange });
  }
  return { points, missing };
}

export function historyStats(points: HistoryPoint[]) {
  if (points.length < 2) return null;
  let peak = -Infinity; let maxDrawdown = 0; let peakDate = points[0].date; let troughDate = points[0].date; let ddPeakDate = points[0].date;
  let best = points[1]; let worst = points[1];
  for (const point of points) {
    // drawdown on P/L-adjusted index to neutralise deposits: use pnlPct-based index
    const index = 100 + point.pnlPct;
    if (index > peak) { peak = index; peakDate = point.date; }
    const drawdown = index - peak;
    if (drawdown < maxDrawdown) { maxDrawdown = drawdown; troughDate = point.date; ddPeakDate = peakDate; }
  }
  for (const point of points.slice(1)) {
    if (point.dayChange > best.dayChange) best = point;
    if (point.dayChange < worst.dayChange) worst = point;
  }
  const upDays = points.slice(1).filter(point => point.dayChange > 0).length;
  return {
    maxDrawdownPts: maxDrawdown, drawdownFrom: ddPeakDate, drawdownTo: troughDate,
    bestDay: { date: best.date, change: best.dayChange }, worstDay: { date: worst.date, change: worst.dayChange },
    upDays, downDays: points.length - 1 - upDays,
  };
}
