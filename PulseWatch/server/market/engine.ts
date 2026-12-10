/**
 * Server-side market engine: ONE poller for the whole app (no matter how many browser tabs),
 * merges providers, keeps the latest quotes in memory, syncs daily bars into SQLite,
 * fires price alerts and records portfolio snapshots. Pushes changes over an event bus (SSE).
 */
import { EventEmitter } from "node:events";
import { config } from "../config.ts";
import { db, getSetting, tx } from "../db.ts";
import { computeClock, easternParts, type MarketClock } from "./clock.ts";
import {
  alpacaClock, alpacaCredentials, alpacaDailyBars, alpacaSnapshots, tradingViewQuotes, yahooAvailable, yahooDailyBars,
  type AlpacaSnapshot, type Bar, type TvQuote,
} from "./providers.ts";
import { positionsBySymbol } from "../portfolio.ts";

export type ExtendedQuote = { session: "pre" | "post"; price: number; change: number; changePct: number; live: boolean };

export type Quote = {
  symbol: string;
  price: number;
  prevClose: number;
  change: number;
  changePct: number;
  open?: number; high?: number; low?: number; volume?: number;
  bid?: number; ask?: number;
  ext: ExtendedQuote | null;
  source: string;
  delayed: boolean;
  updatedAt: number;
  stale: boolean;
};

export type SymbolMeta = {
  sector?: string; industry?: string; marketCap?: number; nextEarnings?: number; nextEarningsTiming?: "bmo" | "amc";
  logo?: string; description?: string; high52?: number; low52?: number; tvExchange?: string;
};

export type ProviderHealth = { name: string; ok: boolean; lastOk?: number; lastError?: string; note?: string };

export const bus = new EventEmitter();
bus.setMaxListeners(100);

export const quotes = new Map<string, Quote>();
export const meta = new Map<string, SymbolMeta>();
export const health: Record<string, ProviderHealth> = {
  alpaca: { name: "Alpaca", ok: false, note: "Not configured" },
  tradingview: { name: "TradingView scanner", ok: false },
  yahoo: { name: "Yahoo history", ok: true },
};

let clock: MarketClock = computeClock();
let alpacaClockCache: { at: number; isOpen?: boolean } = { at: 0 };
let lastTvAt = 0;
let lastSnapshotAt = 0;
let timer: NodeJS.Timeout | null = null;
let running = false;
let lastTickAt = 0;

export const getClock = () => clock;
export const lastTick = () => lastTickAt;

/** Market-data sync health for the UI's "last update" indicator. */
const sync = { lastAttemptAt: 0, lastSuccessAt: 0, lastError: null as string | null, fresh: 0, stale: 0 };
export function syncStatus() {
  return { ...sync, intervalSec: intervalFor(clock.phase), lastTickAt };
}

type SymbolRow = { symbol: string; exchange: string; alert_above: number | null; alert_below: number | null };
const listSymbols = () => db.prepare("SELECT symbol, exchange, alert_above, alert_below FROM symbols ORDER BY symbol").all() as SymbolRow[];

function intervalFor(phase: MarketClock["phase"]) {
  const custom = (key: string, fallback: number) => Number(getSetting(key)) || fallback;
  if (phase === "regular") return custom("refresh.regular", config.refreshRegularSec);
  if (phase === "closed") return custom("refresh.closed", config.refreshClosedSec);
  return custom("refresh.extended", config.refreshExtendedSec);
}

async function refreshClock() {
  const now = Date.now();
  if (alpacaCredentials() && now - alpacaClockCache.at > 5 * 60_000) {
    const answer = await alpacaClock().catch(() => null);
    alpacaClockCache = { at: now, isOpen: answer ? answer.is_open : undefined };
  }
  clock = computeClock(new Date(), alpacaCredentials() ? alpacaClockCache.isOpen : undefined);
}

function pct(change: number, base: number) {
  return base ? (change / base) * 100 : 0;
}

function mergeQuote(symbol: string, alp: AlpacaSnapshot | undefined, tv: TvQuote | undefined): Quote | null {
  const phase = clock.phase;
  const today = clock.tradingDate;
  const tradeEt = alp?.lastTradeAt ? easternParts(new Date(alp.lastTradeAt)) : null;
  const tradeToday = tradeEt?.date === today;

  let price: number | undefined; let prevClose: number | undefined; let source = "";
  if (phase === "regular" && alp?.lastTradePrice && tradeToday) {
    price = alp.lastTradePrice; prevClose = alp.prevClose ?? tv?.prevClose; source = "Alpaca IEX (real-time)";
  } else if (tv?.price) {
    price = tv.price; prevClose = tv.prevClose ?? alp?.prevClose; source = tv.delaySeconds ? `TradingView (${Math.round(tv.delaySeconds / 60)}m delayed)` : "TradingView";
  } else if (alp?.dailyClose) {
    const barIsToday = alp.dailyBarDate === today;
    price = phase === "premarket" && barIsToday ? alp.prevClose : alp.dailyClose;
    prevClose = alp.prevClose; source = "Alpaca IEX";
  }
  if (!price) return null;
  prevClose ||= price;

  let ext: ExtendedQuote | null = null;
  const makeExt = (session: "pre" | "post", extPrice: number | undefined, live: boolean) =>
    extPrice && Math.abs(extPrice - price!) > 1e-9 ? { session, price: extPrice, change: extPrice - price!, changePct: pct(extPrice - price!, price!), live } : null;
  if (phase === "premarket") {
    const iex = tradeToday && tradeEt!.minutes < 570 ? alp!.lastTradePrice : undefined;
    ext = makeExt("pre", iex ?? tv?.preClose, Boolean(iex));
  } else if (phase === "afterhours") {
    const iex = tradeToday && tradeEt!.minutes >= 960 ? alp!.lastTradePrice : undefined;
    ext = makeExt("post", iex ?? tv?.postClose, Boolean(iex));
  } else if (phase === "closed") {
    ext = makeExt("post", tv?.postClose, false);
  }

  const change = price - prevClose;
  return {
    symbol, price, prevClose, change, changePct: pct(change, prevClose),
    open: tv?.open ?? alp?.open, high: tv?.high ?? alp?.high, low: tv?.low ?? alp?.low, volume: tv?.volume ?? alp?.volume,
    bid: alp?.bid, ask: alp?.ask, ext, source, delayed: !source.includes("real-time"), updatedAt: Date.now(), stale: false,
  };
}

async function tick() {
  if (running) return;
  running = true;
  try {
    await refreshClock();
    const rows = listSymbols();
    const symbols = rows.map(row => row.symbol);
    if (!symbols.length) { bus.emit("quotes", { clock }); return; }

    const useAlpaca = Boolean(alpacaCredentials());
    // TradingView carries extended-hours prices, consolidated volume and metadata. While Alpaca streams the
    // regular session in real time we only need TV once a minute; otherwise it is the primary source.
    const needTv = !useAlpaca || clock.phase !== "regular" || Date.now() - lastTvAt > 60_000;
    const [alpResult, tvResult] = await Promise.allSettled([
      useAlpaca ? alpacaSnapshots(symbols) : Promise.resolve(new Map<string, AlpacaSnapshot>()),
      needTv ? tradingViewQuotes(rows) : Promise.resolve(null),
    ]);

    if (useAlpaca) {
      if (alpResult.status === "fulfilled") health.alpaca = { name: "Alpaca", ok: true, lastOk: Date.now(), note: `IEX feed · ${alpResult.value.size}/${symbols.length} symbols` };
      else health.alpaca = { ...health.alpaca, name: "Alpaca", ok: false, lastError: String((alpResult.reason as Error)?.message || alpResult.reason) };
    } else health.alpaca = { name: "Alpaca", ok: false, note: "Not configured — add free API keys in Settings for real-time regular-session quotes" };

    let tvMap: Map<string, TvQuote> | null = null;
    if (tvResult.status === "fulfilled" && tvResult.value) {
      tvMap = tvResult.value; lastTvAt = Date.now();
      health.tradingview = { name: "TradingView scanner", ok: true, lastOk: Date.now(), note: `${tvMap.size}/${symbols.length} symbols · extended hours & metadata` };
      for (const [symbol, quote] of tvMap) {
        meta.set(symbol, {
          sector: quote.sector, industry: quote.industry, marketCap: quote.marketCap, nextEarnings: quote.nextEarnings, nextEarningsTiming: quote.nextEarningsTiming,
          logo: quote.logo, description: quote.description, high52: quote.high52, low52: quote.low52, tvExchange: quote.exchange,
        });
      }
    } else if (tvResult.status === "rejected") {
      health.tradingview = { ...health.tradingview, ok: false, lastError: String((tvResult.reason as Error)?.message || tvResult.reason) };
    }

    const alpMap = alpResult.status === "fulfilled" ? alpResult.value : new Map<string, AlpacaSnapshot>();
    sync.lastAttemptAt = Date.now();
    // Success = at least one provider delivered prices this tick (a skipped TV call while Alpaca is live is fine)
    if (alpMap.size > 0 || (tvMap && tvMap.size > 0)) { sync.lastSuccessAt = Date.now(); sync.lastError = null; }
    else {
      const reasons = [alpResult, tvResult].filter(r => r.status === "rejected").map(r => String(((r as PromiseRejectedResult).reason as Error)?.message || (r as PromiseRejectedResult).reason));
      sync.lastError = reasons.join(" · ") || "No provider returned prices";
    }
    for (const symbol of symbols) {
      const previous = quotes.get(symbol);
      // When TV was skipped this tick, re-use its last values through the previous quote
      const tv = tvMap?.get(symbol) ?? (previous && !tvMap ? tvFromPrevious(previous, symbol) : undefined);
      const merged = mergeQuote(symbol, alpMap.get(symbol), tv);
      if (merged) quotes.set(symbol, merged);
      else if (previous) quotes.set(symbol, { ...previous, stale: true });
    }
    for (const symbol of [...quotes.keys()]) if (!symbols.includes(symbol)) quotes.delete(symbol);
    sync.fresh = symbols.filter(symbol => quotes.get(symbol) && !quotes.get(symbol)!.stale).length;
    sync.stale = symbols.length - sync.fresh;

    checkAlerts(rows);
    recordSnapshot();
    lastTickAt = Date.now();
    bus.emit("quotes", { clock });
  } catch (error) {
    sync.lastAttemptAt = Date.now(); sync.lastError = (error as Error).message;
    console.error("[engine] tick failed", error);
  } finally {
    running = false;
  }
}

function tvFromPrevious(previous: Quote, symbol: string): TvQuote {
  const info = meta.get(symbol);
  return {
    price: previous.price, prevClose: previous.prevClose, open: previous.open, high: previous.high, low: previous.low, volume: previous.volume,
    preClose: previous.ext?.session === "pre" ? previous.ext.price : undefined,
    postClose: previous.ext?.session === "post" ? previous.ext.price : undefined,
    high52: info?.high52, low52: info?.low52, delaySeconds: previous.delayed ? 900 : 0,
  };
}

function schedule() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(async () => { await tick(); schedule(); }, intervalFor(clock.phase) * 1000);
}

/** Forces an immediate refresh (e.g. after adding symbols or saving keys). */
export async function refreshNow() {
  await tick();
  schedule();
}

// ───────────────────────────── Alerts ─────────────────────────────

const alertMemory = new Map<string, "above" | "below" | null>();

function checkAlerts(rows: SymbolRow[]) {
  for (const row of rows) {
    const quote = quotes.get(row.symbol);
    if (!quote || quote.stale) continue;
    const price = quote.ext?.price ?? quote.price;
    let state: "above" | "below" | null = null;
    if (row.alert_above && price >= row.alert_above) state = "above";
    else if (row.alert_below && price <= row.alert_below) state = "below";
    const previous = alertMemory.get(row.symbol);
    alertMemory.set(row.symbol, state);
    if (state && state !== previous && previous !== undefined) {
      const threshold = state === "above" ? row.alert_above! : row.alert_below!;
      const info = db.prepare("INSERT INTO alert_events(symbol, kind, threshold, price, created_at) VALUES(?, ?, ?, ?, ?)").run(row.symbol, state, threshold, price, Date.now());
      bus.emit("alert", { id: Number(info.lastInsertRowid), symbol: row.symbol, kind: state, threshold, price, createdAt: Date.now() });
    }
  }
}

// ──────────────────────────── Snapshots ───────────────────────────

function recordSnapshot() {
  const now = Date.now();
  const due = clock.phase === "closed" ? now - lastSnapshotAt > 60 * 60_000 : now - lastSnapshotAt > 5 * 60_000;
  if (!due) return;
  const positions = [...positionsBySymbol().values()].filter(position => position.shares > 0);
  if (!positions.length) return;
  let value = 0; let cost = 0; let day = 0; let priced = 0;
  for (const position of positions) {
    const quote = quotes.get(position.symbol);
    cost += position.costBasis;
    if (!quote) { value += position.costBasis; continue; }
    priced += 1;
    value += position.shares * quote.price;
    day += position.shares * quote.change;
  }
  if (!priced) return;
  lastSnapshotAt = now;
  db.prepare("INSERT OR REPLACE INTO portfolio_snapshots(ts, date, phase, market_value, cost_basis, unrealized, day_change, positions) VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
    .run(now, clock.tradingDate, clock.phase, value, cost, value - cost, day, positions.length);
  // keep fine-grained snapshots for 30 days, then one per day
  const cutoff = now - 30 * 86400_000;
  db.prepare(`DELETE FROM portfolio_snapshots WHERE ts < ? AND ts NOT IN (SELECT MAX(ts) FROM portfolio_snapshots WHERE ts < ? GROUP BY date)`).run(cutoff, cutoff);
}

// ─────────────────────────── Daily bars sync ──────────────────────────

let barsSyncing: Promise<void> | null = null;
let lastBarsSync = 0;

function isoDaysAgo(days: number) {
  return new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
}

function storeBars(symbol: string, bars: Bar[]) {
  if (!bars.length) return;
  const insert = db.prepare("INSERT OR REPLACE INTO daily_bars(symbol, date, o, h, l, c, v) VALUES(?, ?, ?, ?, ?, ?, ?)");
  tx(() => { for (const bar of bars) insert.run(symbol, bar.date, bar.o, bar.h, bar.l, bar.c, bar.v); });
}

/** Incrementally pulls daily bars (≈2 years for new symbols). Alpaca in batches, Yahoo per-symbol fallback. */
export function syncBars(onlySymbols?: string[]) {
  if (barsSyncing) return barsSyncing;
  barsSyncing = (async () => {
    const symbols = onlySymbols?.length ? onlySymbols : listSymbols().map(row => row.symbol);
    const lastDates = new Map((db.prepare("SELECT symbol, MAX(date) AS last FROM daily_bars GROUP BY symbol").all() as Array<{ symbol: string; last: string }>).map(row => [row.symbol, row.last]));
    const stale = symbols.filter(symbol => (lastDates.get(symbol) || "") < isoDaysAgo(1));
    if (!stale.length) return;
    const newOnes = stale.filter(symbol => !lastDates.has(symbol));
    const updates = stale.filter(symbol => lastDates.has(symbol));
    const covered = new Set<string>();
    if (alpacaCredentials()) {
      for (const [group, start] of [[newOnes, isoDaysAgo(760)], [updates, updates.reduce((min, symbol) => (lastDates.get(symbol)! < min ? lastDates.get(symbol)! : min), isoDaysAgo(10))]] as const) {
        if (!group.length) continue;
        try {
          const result = await alpacaDailyBars(group, start);
          for (const [symbol, bars] of result) { storeBars(symbol, bars); if (bars.length) covered.add(symbol); }
        } catch (error) { console.warn("[bars] alpaca failed", (error as Error).message); }
      }
    }
    for (const symbol of stale.filter(value => !covered.has(value))) {
      if (!yahooAvailable()) { health.yahoo = { name: "Yahoo history", ok: false, note: "Rate-limited — backing off for 30 min" }; break; }
      try {
        const bars = await yahooDailyBars(symbol, lastDates.has(symbol) ? "1mo" : "2y");
        storeBars(symbol, bars);
        health.yahoo = { name: "Yahoo history", ok: true, lastOk: Date.now(), note: "Daily history fallback" };
      } catch (error) {
        health.yahoo = { name: "Yahoo history", ok: false, lastError: (error as Error).message };
      }
      await new Promise(resolve => setTimeout(resolve, 400));
    }
    lastBarsSync = Date.now();
    bus.emit("bars", { symbols: stale });
  })().finally(() => { barsSyncing = null; });
  return barsSyncing;
}

export function startEngine() {
  void tick().then(schedule);
  void syncBars();
  // Re-sync bars after the close and periodically (cheap: incremental)
  setInterval(() => {
    const et = easternParts();
    const afterClose = et.minutes >= 16 * 60 + 20;
    if (afterClose && Date.now() - lastBarsSync > 3 * 3600_000) void syncBars();
    else if (Date.now() - lastBarsSync > 12 * 3600_000) void syncBars();
  }, 10 * 60_000);
}
