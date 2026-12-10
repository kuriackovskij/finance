/**
 * Market data providers.
 *
 *  - Alpaca (primary, needs free keys): ONE batched snapshot request covers every symbol,
 *    so 20, 50 or 100 symbols cost the same single call per refresh (free plan: 200 calls/min).
 *  - TradingView scanner (no key): batched quotes incl. pre/post-market prices, 52w range,
 *    sector/industry, market cap, next earnings date, logo. Covers OTC (e.g. ABBNY) which IEX does not.
 *  - Yahoo chart API (no key): history fallback for symbols Alpaca does not cover.
 */
import { config } from "../config.ts";
import { getSetting } from "../db.ts";

const UA = "PulseWatch/2.0 (self-hosted portfolio tracker)";

/** Yahoo is best-effort: after a 429 we leave it alone for a while instead of hammering it. */
let yahooBlockedUntil = 0;
export const yahooAvailable = () => Date.now() > yahooBlockedUntil;
const ALPACA_DATA = "https://data.alpaca.markets/v2";

export type Bar = { date: string; o: number; h: number; l: number; c: number; v: number };
export type IntradayPoint = { time: number; o: number; h: number; l: number; c: number; v: number };

export type AlpacaSnapshot = {
  price?: number; prevClose?: number; open?: number; high?: number; low?: number; volume?: number;
  lastTradeAt?: string; lastTradePrice?: number; bid?: number; ask?: number; quoteAt?: string; dailyBarDate?: string; dailyClose?: number;
};

export type TvQuote = {
  price?: number; prevClose?: number; open?: number; high?: number; low?: number; volume?: number;
  preClose?: number; preChange?: number; postClose?: number; postChange?: number;
  high52?: number; low52?: number; sector?: string; industry?: string; marketCap?: number;
  nextEarnings?: number; nextEarningsTiming?: EarningsTiming; logo?: string; description?: string; exchange?: string; delaySeconds?: number;
};

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}
function positive(value: unknown): value is number {
  return finite(value) && value > 0;
}

async function fetchJson<T>(url: string, init: RequestInit = {}, timeoutMs = 12_000): Promise<T> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) {
    const error = new Error(`${new URL(url).host} responded ${response.status}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  return response.json() as Promise<T>;
}

// ───────────────────────────── Alpaca ─────────────────────────────

export function alpacaCredentials() {
  const keyId = getSetting("alpaca.keyId") || config.alpacaKeyId;
  const secret = getSetting("alpaca.secret") || config.alpacaSecret;
  return keyId && secret ? { keyId, secret, feed: getSetting("alpaca.feed") || config.alpacaFeed } : null;
}

function alpacaHeaders() {
  const credentials = alpacaCredentials();
  if (!credentials) throw new Error("Alpaca is not configured");
  return { "APCA-API-KEY-ID": credentials.keyId, "APCA-API-SECRET-KEY": credentials.secret, Accept: "application/json" };
}

/** Alpaca uses BRK.B style; our canonical symbols already use dots. */
export async function alpacaSnapshots(symbols: string[]) {
  const credentials = alpacaCredentials();
  const result = new Map<string, AlpacaSnapshot>();
  if (!credentials || !symbols.length) return result;
  type Raw = Record<string, {
    latestTrade?: { p: number; t: string }; latestQuote?: { ap: number; bp: number; t: string };
    minuteBar?: { c: number }; dailyBar?: { o: number; h: number; l: number; c: number; v: number; t: string };
    prevDailyBar?: { c: number };
  } | null>;
  for (let i = 0; i < symbols.length; i += 200) {
    const chunk = symbols.slice(i, i + 200).filter(symbol => /^[A-Z.]+$/.test(symbol));
    if (!chunk.length) continue;
    const raw = await fetchJson<Raw>(`${ALPACA_DATA}/stocks/snapshots?symbols=${encodeURIComponent(chunk.join(","))}&feed=${credentials.feed}`, { headers: alpacaHeaders() });
    for (const [symbol, snap] of Object.entries(raw)) {
      if (!snap) continue;
      result.set(symbol, {
        price: snap.latestTrade?.p ?? snap.minuteBar?.c ?? snap.dailyBar?.c,
        prevClose: snap.prevDailyBar?.c,
        open: snap.dailyBar?.o, high: snap.dailyBar?.h, low: snap.dailyBar?.l, volume: snap.dailyBar?.v,
        lastTradeAt: snap.latestTrade?.t, lastTradePrice: snap.latestTrade?.p,
        bid: positive(snap.latestQuote?.bp) ? snap.latestQuote!.bp : undefined,
        ask: positive(snap.latestQuote?.ap) ? snap.latestQuote!.ap : undefined,
        quoteAt: snap.latestQuote?.t, dailyBarDate: snap.dailyBar?.t ? easternDate(snap.dailyBar.t) : undefined, dailyClose: snap.dailyBar?.c,
      });
    }
  }
  return result;
}

export async function alpacaClock() {
  const headers = alpacaHeaders();
  for (const base of ["https://paper-api.alpaca.markets", "https://api.alpaca.markets"]) {
    try {
      return await fetchJson<{ is_open: boolean; next_open: string; next_close: string; timestamp: string }>(`${base}/v2/clock`, { headers }, 6000);
    } catch { /* paper keys only work on paper, live on live */ }
  }
  return null;
}

/** Daily bars for many symbols, paginated. Returns symbol -> bars (ascending). */
export async function alpacaDailyBars(symbols: string[], startDate: string) {
  const credentials = alpacaCredentials();
  const out = new Map<string, Bar[]>();
  if (!credentials || !symbols.length) return out;
  const valid = symbols.filter(symbol => /^[A-Z.]+$/.test(symbol));
  for (let i = 0; i < valid.length; i += 50) {
    const chunk = valid.slice(i, i + 50);
    let pageToken = "";
    for (let page = 0; page < 40; page += 1) {
      const url = `${ALPACA_DATA}/stocks/bars?symbols=${encodeURIComponent(chunk.join(","))}&timeframe=1Day&start=${startDate}&limit=10000&adjustment=split&feed=${credentials.feed}${pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : ""}`;
      const payload = await fetchJson<{ bars?: Record<string, Array<{ t: string; o: number; h: number; l: number; c: number; v: number }>>; next_page_token?: string | null }>(url, { headers: alpacaHeaders() }, 20_000);
      for (const [symbol, bars] of Object.entries(payload.bars || {})) {
        const list = out.get(symbol) || [];
        for (const bar of bars) list.push({ date: easternDate(bar.t), o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v });
        out.set(symbol, list);
      }
      if (!payload.next_page_token) break;
      pageToken = payload.next_page_token;
    }
  }
  return out;
}

export async function alpacaIntraday(symbol: string, timeframe: string, startIso: string) {
  const credentials = alpacaCredentials();
  if (!credentials) return null;
  const url = `${ALPACA_DATA}/stocks/${encodeURIComponent(symbol)}/bars?timeframe=${timeframe}&start=${encodeURIComponent(startIso)}&limit=10000&adjustment=split&feed=${credentials.feed}`;
  const payload = await fetchJson<{ bars?: Array<{ t: string; o: number; h: number; l: number; c: number; v: number }> }>(url, { headers: alpacaHeaders() });
  return (payload.bars || []).map(bar => ({ time: Math.floor(Date.parse(bar.t) / 1000), o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v }));
}

export async function alpacaVerify(keyId: string, secret: string, feed: string) {
  const response = await fetch(`${ALPACA_DATA}/stocks/snapshots?symbols=AAPL&feed=${feed}`, {
    headers: { "APCA-API-KEY-ID": keyId, "APCA-API-SECRET-KEY": secret }, signal: AbortSignal.timeout(8000),
  });
  return response.ok ? { ok: true as const } : { ok: false as const, status: response.status };
}

function easternDate(iso: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(iso));
}

// ─────────────────────────── TradingView ──────────────────────────

const TV_EXCHANGES = ["NASDAQ", "NYSE", "AMEX", "NYSE ARCA", "CBOE", "OTC"];
export type EarningsTiming = "bmo" | "amc";

const TV_COLUMNS = [
  "name", "description", "close", "change_abs", "open", "high", "low", "volume",
  "premarket_close", "premarket_change_abs", "postmarket_close", "postmarket_change_abs",
  "price_52_week_high", "price_52_week_low", "sector", "industry", "market_cap_basic",
  "earnings_release_next_date", "earnings_release_next_time", "logoid", "exchange", "update_mode",
];

function tvExchangeFor(exchange: string) {
  const value = exchange.toUpperCase();
  if (["NMS", "NGM", "NCM", "NASDAQ", "NAS"].includes(value)) return "NASDAQ";
  if (["NYQ", "NYSE", "NYS"].includes(value)) return "NYSE";
  if (["ASE", "AMEX", "NYSEAMERICAN"].includes(value)) return "AMEX";
  if (["PCX", "ARCA", "NYSEARCA"].includes(value)) return "NYSE ARCA";
  if (["PNK", "OTC", "OTCMKTS", "OQB", "OQX"].includes(value)) return "OTC";
  if (["BTS", "BATS", "CBOE"].includes(value)) return "CBOE";
  return "";
}

export async function tradingViewQuotes(items: Array<{ symbol: string; exchange: string }>) {
  const result = new Map<string, TvQuote>();
  if (!items.length) return result;
  const tickers: string[] = [];
  const preferred = new Map<string, string>();
  for (const item of items) {
    const primary = tvExchangeFor(item.exchange);
    preferred.set(item.symbol, primary);
    for (const exchange of primary ? [primary, ...TV_EXCHANGES.filter(value => value !== primary)] : TV_EXCHANGES) tickers.push(`${exchange}:${item.symbol}`);
  }
  const payload = await fetchJson<{ data?: Array<{ s: string; d: Array<string | number | null> }> }>("https://scanner.tradingview.com/america/scan", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ symbols: { tickers, query: { types: [] } }, columns: TV_COLUMNS }),
  }, 15_000);
  for (const row of payload.data || []) {
    const [exchange, ticker] = row.s.split(":");
    const symbol = ticker;
    const existing = result.get(symbol);
    if (existing && existing.exchange === preferred.get(symbol)) continue;
    if (existing && exchange !== preferred.get(symbol)) continue;
    const d = Object.fromEntries(TV_COLUMNS.map((column, index) => [column, row.d[index]]));
    const close = positive(d.close) ? d.close : undefined;
    const change = finite(d.change_abs) ? d.change_abs : undefined;
    const mode = typeof d.update_mode === "string" ? d.update_mode : "";
    const delay = /delayed_streaming_(\d+)/.exec(mode)?.[1];
    result.set(symbol, {
      price: close, prevClose: close !== undefined && change !== undefined ? close - change : undefined,
      open: positive(d.open) ? d.open : undefined, high: positive(d.high) ? d.high : undefined, low: positive(d.low) ? d.low : undefined,
      volume: finite(d.volume) ? d.volume : undefined,
      preClose: positive(d.premarket_close) ? d.premarket_close : undefined, preChange: finite(d.premarket_change_abs) ? d.premarket_change_abs : undefined,
      postClose: positive(d.postmarket_close) ? d.postmarket_close : undefined, postChange: finite(d.postmarket_change_abs) ? d.postmarket_change_abs : undefined,
      high52: positive(d.price_52_week_high) ? d.price_52_week_high : undefined, low52: positive(d.price_52_week_low) ? d.price_52_week_low : undefined,
      sector: typeof d.sector === "string" ? d.sector : undefined, industry: typeof d.industry === "string" ? d.industry : undefined,
      marketCap: finite(d.market_cap_basic) ? d.market_cap_basic : undefined,
      nextEarnings: finite(d.earnings_release_next_date) ? d.earnings_release_next_date * 1000 : undefined,
      // TradingView: -1 before market open, 1 after close (timestamp is then the scheduled time); 0 = time not announced
      // (timestamp is a 12:00 UTC placeholder for the date)
      nextEarningsTiming: d.earnings_release_next_time === -1 ? "bmo" : d.earnings_release_next_time === 1 ? "amc" : undefined,
      logo: typeof d.logoid === "string" && d.logoid ? `https://s3-symbol-logo.tradingview.com/${d.logoid}.svg` : undefined,
      description: typeof d.description === "string" ? d.description : undefined,
      exchange, delaySeconds: delay ? Number(delay) : 0,
    });
  }
  return result;
}

// ────────────────────────────── Yahoo ─────────────────────────────

const yahooSymbol = (symbol: string) => symbol.replace(/\./g, "-");

type YahooChart = { chart?: { result?: Array<{
  meta?: { regularMarketPrice?: number; chartPreviousClose?: number; previousClose?: number };
  timestamp?: number[];
  indicators?: { quote?: Array<{ open?: (number | null)[]; high?: (number | null)[]; low?: (number | null)[]; close?: (number | null)[]; volume?: (number | null)[] }> };
}> } };

async function yahooChart(symbol: string, range: string, interval: string, prePost: boolean) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol(symbol))}?range=${range}&interval=${interval}&includePrePost=${prePost}&events=split`;
  if (!yahooAvailable()) throw new Error("Yahoo is rate-limited; backing off");
  let payload: YahooChart;
  try {
    payload = await fetchJson<YahooChart>(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
  } catch (error) {
    if ((error as { status?: number }).status === 429) yahooBlockedUntil = Date.now() + 30 * 60_000;
    throw error;
  }
  const result = payload.chart?.result?.[0];
  const quote = result?.indicators?.quote?.[0];
  const points: IntradayPoint[] = [];
  (result?.timestamp || []).forEach((time, index) => {
    const close = quote?.close?.[index];
    if (!positive(close)) return;
    points.push({ time, o: quote?.open?.[index] ?? close, h: quote?.high?.[index] ?? close, l: quote?.low?.[index] ?? close, c: close, v: quote?.volume?.[index] ?? 0 });
  });
  return { points, meta: result?.meta };
}

export async function yahooDailyBars(symbol: string, range = "2y"): Promise<Bar[]> {
  const { points } = await yahooChart(symbol, range, "1d", false);
  return points.map(point => ({ date: easternDate(new Date(point.time * 1000).toISOString()), o: point.o, h: point.h, l: point.l, c: point.c, v: point.v }));
}

export async function yahooIntraday(symbol: string, range: string, interval: string) {
  return (await yahooChart(symbol, range, interval, true)).points;
}

export async function yahooSearch(query: string) {
  const url = `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=10&newsCount=0&listsCount=0`;
  if (!yahooAvailable()) return [];
  const payload = await fetchJson<{ quotes?: Array<{ symbol: string; shortname?: string; longname?: string; exchDisp?: string; exchange?: string; quoteType?: string }> }>(url, { headers: { "User-Agent": UA } }, 8000);
  return (payload.quotes || [])
    .filter(quote => ["EQUITY", "ETF"].includes(quote.quoteType || "") && /^[A-Z][A-Z0-9-]{0,9}$/.test(quote.symbol))
    .map(quote => ({ symbol: quote.symbol.replace(/-/g, "."), name: quote.longname || quote.shortname || quote.symbol, exchange: quote.exchange || quote.exchDisp || "", type: quote.quoteType || "" }));
}
