/**
 * Import of the "My Stocks Portfolio & Widget" (Android) CSV export.
 *
 *  Id,Symbol,Name,Display Symbol,Exchange,Portfolio,Currency,Shares Owned,Cost Per Share,Commission,
 *  Transaction Date,Transaction Time,Purchase Exchange Rate,Purchase Exchange Currencies,Type,...
 *
 * A row with empty "Shares Owned" is the symbol header (watchlist entry); rows with shares are transactions.
 */
import { backupDatabase, db, tx } from "./db.ts";
import { positionsBySymbol, computePosition, type Lot } from "./portfolio.ts";

export type ImportMode = "merge" | "rebuild";

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = []; let field = ""; let quoted = false;
  const input = text.replace(/^﻿/, "");
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quoted) {
      if (ch === '"' && input[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { row.push(field); field = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter(r => r.some(cell => cell.trim() !== ""));
}

const EXCHANGES: Record<string, string> = {
  NMS: "NASDAQ", NGM: "NASDAQ", NCM: "NASDAQ", NAS: "NASDAQ", NYQ: "NYSE", NYS: "NYSE", ASE: "AMEX", PCX: "NYSE ARCA",
  PNK: "OTC", OQB: "OTC", OQX: "OTC", BTS: "CBOE", BATS: "CBOE",
};

function normalizeSymbol(raw: string) {
  let symbol = raw.trim().toUpperCase();
  if (/^[A-Z]{1,5}-[A-Z]{1,2}$/.test(symbol)) symbol = symbol.replace("-", "."); // BRK-B (Yahoo) → BRK.B
  return symbol;
}

function parseDate(date: string, time: string) {
  const match = /^(\d{4}-\d{2}-\d{2})(?:\s+GMT([+-])(\d{2}):?(\d{2}))?/.exec(date.trim());
  if (!match) return null;
  const [, day, sign, hh, mm] = match;
  const clock = /^\d{1,2}:\d{2}(:\d{2})?$/.test(time.trim()) ? time.trim().padStart(8, "0").slice(0, 8) : "12:00:00";
  const iso = `${day}T${clock.length === 5 ? `${clock}:00` : clock}${sign ? `${sign}${hh}:${mm}` : "Z"}`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

const num = (value: string) => {
  const cleaned = value.replace(/[\s,]/g, "");
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
};

export type ParsedImport = {
  symbols: Map<string, { name: string; exchange: string; currency: string }>;
  lots: Array<Omit<Lot, "id"> & { external_id: string }>;
  portfolios: string[];
  warnings: string[];
};

export function parseMspCsv(text: string, portfolioFilter?: string): ParsedImport {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error("The file is empty.");
  const header = rows[0].map(cell => cell.trim().toLowerCase());
  const col = (name: string) => header.indexOf(name);
  const idx = {
    id: col("id"), symbol: col("symbol"), name: col("name"), exchange: col("exchange"), portfolio: col("portfolio"), currency: col("currency"),
    shares: col("shares owned"), price: col("cost per share"), commission: col("commission"), date: col("transaction date"), time: col("transaction time"),
    type: col("type"), notes: col("notes"),
  };
  if (idx.symbol < 0 || idx.shares < 0 || idx.price < 0) throw new Error("This does not look like a My Stocks Portfolio export (missing Symbol / Shares Owned / Cost Per Share columns).");
  const get = (row: string[], i: number) => (i >= 0 && i < row.length ? row[i].trim() : "");

  const result: ParsedImport = { symbols: new Map(), lots: [], portfolios: [], warnings: [] };
  const portfolios = new Set<string>();
  for (const [lineIndex, row] of rows.slice(1).entries()) {
    const line = lineIndex + 2;
    const rawSymbol = get(row, idx.symbol);
    if (!rawSymbol) continue;
    const portfolio = get(row, idx.portfolio);
    if (portfolio) portfolios.add(portfolio);
    if (portfolioFilter && portfolio && portfolio !== portfolioFilter) continue;
    const symbol = normalizeSymbol(rawSymbol);
    if (!/^[A-Z0-9][A-Z0-9.^=-]{0,14}$/.test(symbol)) { result.warnings.push(`Line ${line}: skipped unsupported symbol "${rawSymbol}"`); continue; }
    if (/\.[A-Z]{1,3}$/.test(symbol) && !/^[A-Z]{1,5}\.[A-Z]$/.test(symbol)) result.warnings.push(`${symbol}: non-US listing — live quotes may be unavailable`);
    const exchangeCode = get(row, idx.exchange).toUpperCase();
    const currency = get(row, idx.currency) || "USD";
    if (!result.symbols.has(symbol)) result.symbols.set(symbol, { name: get(row, idx.name), exchange: EXCHANGES[exchangeCode] || exchangeCode, currency });
    if (currency !== "USD" && !result.warnings.some(w => w.startsWith(`${symbol}: currency`))) result.warnings.push(`${symbol}: currency ${currency} — values are shown without FX conversion`);

    const shares = num(get(row, idx.shares));
    if (shares === null) continue; // header / watch row
    if (shares <= 0) { result.warnings.push(`Line ${line}: ${symbol} has non-positive shares, skipped`); continue; }
    const price = num(get(row, idx.price)) ?? 0;
    const typeRaw = get(row, idx.type).toLowerCase();
    const type = typeRaw === "sell" ? "SELL" : typeRaw === "buy" || typeRaw === "" ? "BUY" : null;
    if (!type) { result.warnings.push(`Line ${line}: ${symbol} transaction type "${typeRaw}" ignored`); continue; }
    const traded = parseDate(get(row, idx.date), get(row, idx.time));
    if (!traded) result.warnings.push(`Line ${line}: ${symbol} has no valid date — using today`);
    result.lots.push({
      symbol, type, shares, price, commission: num(get(row, idx.commission)) ?? 0, traded_at: traded || new Date().toISOString(),
      notes: get(row, idx.notes), source: "csv", external_id: get(row, idx.id) || `line-${line}`,
    });
  }
  result.portfolios = [...portfolios];
  if (result.portfolios.length > 1 && !portfolioFilter) result.warnings.push(`File contains ${result.portfolios.length} portfolios (${result.portfolios.join(", ")}) — all are combined.`);
  if (!result.symbols.size) throw new Error("No symbols found in the file.");
  return result;
}

type Row = { symbol: string; name: string; status: "new" | "updated" | "unchanged" | "removed" | "kept"; before: { shares: number; avgCost: number } | null; after: { shares: number; avgCost: number } | null };

export function previewImport(text: string, mode: ImportMode, keepWatchOnly: boolean, portfolio?: string) {
  const parsed = parseMspCsv(text, portfolio);
  const existing = db.prepare("SELECT symbol, name FROM symbols").all() as Array<{ symbol: string; name: string }>;
  const positions = positionsBySymbol();
  const rows: Row[] = [];
  const lotsBySymbol = new Map<string, Lot[]>();
  parsed.lots.forEach((lot, i) => lotsBySymbol.set(lot.symbol, [...(lotsBySymbol.get(lot.symbol) || []), { ...lot, id: i }]));
  const existingSet = new Set(existing.map(row => row.symbol));
  const snap = (shares: number, avgCost: number) => ({ shares: Math.round(shares * 1e6) / 1e6, avgCost: Math.round(avgCost * 1e4) / 1e4 });

  for (const [symbol, info] of parsed.symbols) {
    const after = computePosition(symbol, lotsBySymbol.get(symbol) || []);
    const before = positions.get(symbol);
    const beforeSnap = existingSet.has(symbol) ? snap(before?.shares || 0, before?.avgCost || 0) : null;
    const afterSnap = snap(after.shares, after.avgCost);
    const status: Row["status"] = !beforeSnap ? "new" : beforeSnap.shares === afterSnap.shares && Math.abs(beforeSnap.avgCost - afterSnap.avgCost) < 0.0001 ? "unchanged" : "updated";
    rows.push({ symbol, name: info.name, status, before: beforeSnap, after: afterSnap });
  }
  for (const row of existing) {
    if (parsed.symbols.has(row.symbol)) continue;
    const before = positions.get(row.symbol);
    const shares = before?.shares || 0;
    const removed = mode === "rebuild" && !(keepWatchOnly && shares === 0);
    rows.push({ symbol: row.symbol, name: row.name, status: removed ? "removed" : "kept", before: snap(shares, before?.avgCost || 0), after: removed ? null : snap(shares, before?.avgCost || 0) });
  }
  const order = { new: 0, updated: 1, removed: 2, unchanged: 3, kept: 4 };
  rows.sort((a, b) => order[a.status] - order[b.status] || a.symbol.localeCompare(b.symbol));
  const count = (status: Row["status"]) => rows.filter(row => row.status === status).length;
  return {
    mode, keepWatchOnly, portfolios: parsed.portfolios, warnings: [...new Set(parsed.warnings)],
    totals: { symbols: parsed.symbols.size, transactions: parsed.lots.length, holdings: rows.filter(row => row.after && row.after.shares > 0).length, watchOnly: rows.filter(row => row.after && row.after.shares === 0).length },
    counts: { new: count("new"), updated: count("updated"), unchanged: count("unchanged"), removed: count("removed"), kept: count("kept") },
    rows,
  };
}

export function applyImport(text: string, mode: ImportMode, keepWatchOnly: boolean, filename: string, portfolio?: string) {
  const preview = previewImport(text, mode, keepWatchOnly, portfolio);
  const parsed = parseMspCsv(text, portfolio);
  const backup = backupDatabase(`before-${mode}`);
  const now = Date.now();
  tx(() => {
    if (mode === "rebuild") {
      db.exec("DELETE FROM lots");
      const removed = preview.rows.filter(row => row.status === "removed").map(row => row.symbol);
      const del = db.prepare("DELETE FROM symbols WHERE symbol = ?");
      for (const symbol of removed) del.run(symbol);
    } else {
      const delLots = db.prepare("DELETE FROM lots WHERE symbol = ?");
      for (const symbol of parsed.symbols.keys()) delLots.run(symbol);
    }
    const upsert = db.prepare(`INSERT INTO symbols(symbol, name, exchange, currency, source, created_at, updated_at) VALUES(?, ?, ?, ?, 'csv', ?, ?)
      ON CONFLICT(symbol) DO UPDATE SET name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE symbols.name END,
        exchange = CASE WHEN excluded.exchange <> '' THEN excluded.exchange ELSE symbols.exchange END, currency = excluded.currency, updated_at = excluded.updated_at`);
    for (const [symbol, info] of parsed.symbols) upsert.run(symbol, info.name, info.exchange, info.currency, now, now);
    const insertLot = db.prepare("INSERT INTO lots(symbol, type, shares, price, commission, traded_at, notes, source, external_id, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'csv', ?, ?)");
    for (const lot of parsed.lots) insertLot.run(lot.symbol, lot.type, lot.shares, lot.price, lot.commission, lot.traded_at, lot.notes, lot.external_id, now);
    db.prepare("INSERT INTO import_log(mode, filename, summary_json, created_at) VALUES(?, ?, ?, ?)").run(mode, filename.slice(0, 200), JSON.stringify({ counts: preview.counts, totals: preview.totals, portfolios: portfolio ? [portfolio] : preview.portfolios, backup }), now);
  });
  return { ...preview, backup };
}
