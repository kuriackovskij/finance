/**
 * One-time migration of the archived PulseWatch v1 data (watchlist, alerts, researched price ranges).
 * Runs on first start when the DB has never seen it. Research ranges become historical analyses (source "legacy").
 */
import fs from "node:fs";
import { config } from "./config.ts";
import { db, getSetting, setSetting, tx } from "./db.ts";
import { storeSymbolAnalysis } from "./ai/jobs.ts";

type Table = { table: string; rows: Array<Record<string, unknown>> };

export function importLegacy(file = config.legacySeed, force = false) {
  if (!force && getSetting("legacy.imported")) return null;
  if (!fs.existsSync(file)) return null;
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as { tables?: Table[] };
  const table = (name: string) => data.tables?.find(entry => entry.table === name)?.rows || [];
  let symbols = 0; let research = 0;
  tx(() => {
    const insert = db.prepare(`INSERT INTO symbols(symbol, name, exchange, logo_url, alert_above, alert_below, source, created_at, updated_at)
      VALUES(?, ?, ?, ?, ?, ?, 'legacy', ?, ?) ON CONFLICT(symbol) DO NOTHING`);
    for (const row of table("watchlist")) {
      const symbol = String(row.symbol || "").toUpperCase();
      if (!symbol) continue;
      const created = Number(row.created_at) || Date.now();
      const info = insert.run(symbol, String(row.company || ""), String(row.exchange || ""), (row.logo_url as string) || null,
        (row.alert_above as number) ?? null, (row.alert_below as number) ?? null, created, Number(row.updated_at) || created);
      symbols += Number(info.changes);
    }
    const already = db.prepare("SELECT 1 FROM analyses WHERE source = 'legacy' AND symbol = ? AND created_at = ?");
    for (const row of table("research_ranges")) {
      const symbol = String(row.symbol || "").toUpperCase();
      const createdAt = Date.parse(String(row.researched_at)) || Number(row.updated_at) || Date.now();
      if (already.get(symbol, createdAt)) continue;
      const zone = (low: string, high: string) => ({ low: Number(row[low]), high: Number(row[high]) });
      const parse = (value: unknown) => { try { return JSON.parse(String(value)); } catch { return []; } };
      const sources = (parse(row.sources_json) as Array<{ title: string; url: string; date?: string }>).map(source => ({ title: source.title, url: source.url, date: source.date ?? null }));
      storeSymbolAnalysis({
        symbol, asOf: String(row.researched_at).slice(0, 10), rating: null as unknown as string, conviction: null, horizon: "12 months",
        fairValue: Number(row.fair_value),
        analystConsensus: { mean: Number(row.fair_value), low: null, high: null, analysts: null, source: sources[0]?.title ?? null, date: sources[0]?.date ?? null },
        zones: {
          strongBuy: zone("strong_buy_low", "strong_buy_high"), buy: zone("buy_zone_low", "buy_zone_high"), hold: zone("hold_zone_low", "hold_zone_high"),
          profitTake: zone("profit_take_low", "profit_take_high"), sellReduce: zone("sell_reduce_low", "sell_reduce_high"),
        },
        zonesDerived: false,
        idealBuy: Number(row.ideal_buy), idealSell: Number(row.ideal_sell), maxWorthPaying: Number(row.max_worth_paying),
        sector: "", industry: "", summary: String(row.summary || ""), thesis: "",
        bullCase: [], bearCase: [], risks: parse(row.risks_json) as string[], catalysts: (parse(row.catalysts_json) as string[]).map(event => ({ event, date: null })),
        positionAction: { action: "watch", rationale: "", amountUsd: null, shares: null, moves: [] }, earnings: { nextDate: null, lastQuarter: null }, sources,
      }, { jobId: null, model: "PulseWatch v1 daily valuation research", source: "legacy", createdAt });
      research += 1;
    }
    setSetting("legacy.imported", new Date().toISOString());
  });
  console.log(`[legacy] imported ${symbols} watchlist symbols and ${research} historical research ranges`);
  return { symbols, research };
}
