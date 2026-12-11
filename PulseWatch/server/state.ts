import { db } from "./db.ts";
import { getClock, health, lastTick, meta, quotes, syncStatus } from "./market/engine.ts";
import { fxRate } from "./market/fx.ts";
import { storageInfo } from "./storage.ts";

const storage = (() => { const info = storageInfo(); return { persistent: info.persistent, kind: info.kind, detail: info.detail }; })();
import { barsFor, positionsBySymbol, technicals, type Technicals } from "./portfolio.ts";
import { latestAnalyses, type AnalysisView } from "./ai/jobs.ts";
import { cashBalance } from "./cash.ts";

export type SymbolRow = {
  symbol: string; name: string; exchange: string; currency: string; logo_url: string | null;
  alert_above: number | null; alert_below: number | null; notes: string; pinned: number; source: string; created_at: number;
};

export function symbolRows() {
  return db.prepare("SELECT * FROM symbols ORDER BY symbol").all() as SymbolRow[];
}

const techCache = new Map<string, { key: string; value: Technicals }>();

function techFor(symbol: string, price?: number) {
  const bars = barsFor(symbol, 400);
  const key = `${bars.length}:${bars.at(-1)?.date}:${price?.toFixed(4)}`;
  const cached = techCache.get(symbol);
  if (cached && cached.key === key) return cached.value;
  const value = technicals(bars, price);
  techCache.set(symbol, { key, value });
  return value;
}

/** Where the current price sits relative to the AI-researched zones. */
function zoneFor(analysis: AnalysisView | undefined, price: number | undefined) {
  const zones = analysis?.zones;
  if (!zones || !price) return null;
  const order: Array<[string, { low: number; high: number } | undefined]> = [
    ["strong_buy", zones.strongBuy], ["buy", zones.buy], ["hold", zones.hold], ["profit_take", zones.profitTake], ["sell", zones.sellReduce],
  ];
  if (zones.strongBuy && price < zones.strongBuy.low) return "strong_buy";
  for (const [name, zone] of order) if (zone && price >= zone.low && price <= zone.high) return name;
  if (zones.sellReduce && price > zones.sellReduce.high) return "sell";
  return null;
}

export function buildState() {
  const rows = symbolRows();
  const positions = positionsBySymbol();
  const analyses = latestAnalyses();
  let marketValue = 0; let costBasis = 0; let dayChange = 0; let extChange = 0; let realized = 0; let prevValue = 0;
  let holdings = 0; let unpriced = 0;
  for (const position of positions.values()) realized += position.realized;

  const items = rows.map(row => {
    const position = positions.get(row.symbol);
    const quote = quotes.get(row.symbol);
    const info = meta.get(row.symbol);
    const analysis = analyses.get(row.symbol);
    const tech = techFor(row.symbol, quote?.price);
    const shares = position?.shares || 0;
    const held = shares > 0;
    let value: number | null = null; let unrealized: number | null = null; let unrealizedPct: number | null = null; let day: number | null = null; let ext: number | null = null;
    if (held) {
      holdings += 1;
      costBasis += position!.costBasis;
      if (quote) {
        value = shares * quote.price;
        unrealized = value - position!.costBasis;
        unrealizedPct = position!.costBasis ? (unrealized / position!.costBasis) * 100 : null;
        day = shares * quote.change;
        ext = quote.ext ? shares * quote.ext.change : 0;
        marketValue += value; dayChange += day; extChange += ext; prevValue += shares * quote.prevClose;
      } else {
        unpriced += 1; marketValue += position!.costBasis; prevValue += position!.costBasis;
      }
    }
    const high52 = info?.high52 ?? tech.high52;
    const low52 = info?.low52 ?? tech.low52;
    return {
      symbol: row.symbol,
      name: row.name || info?.description || row.symbol,
      exchange: info?.tvExchange || row.exchange,
      currency: row.currency,
      logo: info?.logo || row.logo_url,
      sector: info?.sector || analysis?.sector || null,
      industry: info?.industry || analysis?.industry || null,
      marketCap: info?.marketCap ?? null,
      nextEarnings: info?.nextEarnings ?? null,
      nextEarningsTiming: info?.nextEarningsTiming ?? null,
      alertAbove: row.alert_above, alertBelow: row.alert_below,
      notes: row.notes, pinned: Boolean(row.pinned), source: row.source, addedAt: row.created_at,
      quote: quote || null,
      position: position && (held || position.realized) ? {
        shares, avgCost: position.avgCost, costBasis: position.costBasis, realized: position.realized,
        firstBuy: position.firstBuy, lots: position.lots, value, unrealized, unrealizedPct, dayChange: day, extChange: ext, weight: 0,
      } : null,
      technicals: { ...tech, high52, low52 },
      analysis: analysis ? {
        id: analysis.id, rating: analysis.rating, conviction: analysis.conviction, fairValue: analysis.fairValue,
        summary: analysis.summary, createdAt: analysis.createdAt, zones: analysis.zones, idealBuy: analysis.idealBuy, idealSell: analysis.idealSell,
        positionAction: analysis.positionAction, source: analysis.source, agent: analysis.agent, model: analysis.model,
        upside: analysis.fairValue && quote ? (analysis.fairValue / quote.price - 1) * 100 : null,
      } : null,
      zone: zoneFor(analysis, quote?.ext?.price ?? quote?.price),
    };
  });

  // Portfolio value = holdings + cash in the brokerage account; weights are shares of that total (holdings + cash = 100%)
  const cash = cashBalance();
  const totalValue = marketValue + cash;
  for (const item of items) if (item.position && item.position.value !== null && totalValue > 0) item.position.weight = (item.position.value / totalValue) * 100;

  const portfolioAnalysis = analyses.get("__portfolio__") || null;
  const openJobs = db.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE status IN ('pending','in_progress')").get() as { n: number };
  const unreadAlerts = db.prepare("SELECT COUNT(*) AS n FROM alert_events WHERE acknowledged = 0").get() as { n: number };

  return {
    generatedAt: Date.now(),
    lastQuoteAt: lastTick(),
    sync: syncStatus(),
    storage,
    clock: getClock(),
    providers: Object.values(health),
    summary: {
      /** holdings only */
      marketValue, costBasis,
      cash, totalValue, cashWeight: totalValue > 0 ? (cash / totalValue) * 100 : 0,
      unrealized: marketValue - costBasis,
      unrealizedPct: costBasis ? (marketValue / costBasis - 1) * 100 : 0,
      dayChange, dayChangePct: prevValue ? (dayChange / prevValue) * 100 : 0,
      extChange, extChangePct: marketValue ? (extChange / marketValue) * 100 : 0,
      realized,
      holdings, watching: items.length - holdings, unpriced,
      fx: fxRate(),
      advancers: items.filter(item => (item.quote?.change ?? 0) > 0).length,
      decliners: items.filter(item => (item.quote?.change ?? 0) < 0).length,
    },
    items,
    portfolioAnalysis,
    openJobs: openJobs.n,
    unreadAlerts: unreadAlerts.n,
  };
}

export type AppState = ReturnType<typeof buildState>;
