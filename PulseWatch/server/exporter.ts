/**
 * Export in the exact CSV layout of the "My Stocks Portfolio" Android app (the format the importer reads),
 * so data can move both ways: MSP → PulseWatch (Import CSV) and PulseWatch → MSP (this file).
 *
 * Layout reproduced from a real MSP export:
 *   header line (followed by 8 spaces), an empty line, then per symbol: one header row without shares,
 *   one row per transaction, and a separator line of 8 spaces. Ids are sequential over all rows.
 *   Dates are local wall-clock dates with the offset of that day ("2026-06-15 GMT+0100") plus "HH:MM:SS".
 *   Exchanges use Yahoo codes (NMS, NYQ …) and class shares use a dash (BRK-B).
 */
import { db } from "./db.ts";

export const MSP_HEADER = "Id,Symbol,Name,Display Symbol,Exchange,Portfolio,Currency,Shares Owned,Cost Per Share,Commission,Transaction Date,Transaction Time,Purchase Exchange Rate,Purchase Exchange Currencies,Type,Accounting,Accounting Execution Ids,Notes,OutgoingCashLink";
const PAD = "        ";
export const DEFAULT_PORTFOLIO = "My own portfolio";

/** PulseWatch exchange names → Yahoo/MSP codes (inverse of the importer's table). */
const EXCHANGE_CODES: Record<string, string> = {
  NASDAQ: "NMS", NYSE: "NYQ", AMEX: "ASE", "NYSE ARCA": "PCX", NYSEARCA: "PCX", ARCA: "PCX", OTC: "PNK", CBOE: "BTS", BATS: "BTS",
};

export function mspExchange(exchange: string | null | undefined) {
  const key = String(exchange || "").trim().toUpperCase();
  return EXCHANGE_CODES[key] || key;
}

export function mspSymbol(symbol: string) {
  return /^[A-Z]{1,5}\.[A-Z]{1,2}$/.test(symbol) ? symbol.replace(".", "-") : symbol; // BRK.B → BRK-B
}

export function validTimeZone(tz: string | undefined) {
  if (!tz) return "UTC";
  try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return tz; } catch { return "UTC"; }
}

/** ISO instant → MSP date ("2026-06-15 GMT+0100") and time ("13:19:00") in the given zone. */
export function mspDateTime(iso: string, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "longOffset",
  }).formatToParts(new Date(iso)).map(part => [part.type, part.value]));
  const offset = /GMT([+-])(\d{2}):?(\d{2})/.exec(parts.timeZoneName || "");
  const gmt = offset ? `GMT${offset[1]}${offset[2]}${offset[3]}` : "GMT+0000";
  return { date: `${parts.year}-${parts.month}-${parts.day} ${gmt}`, time: `${parts.hour}:${parts.minute}:${parts.second}` };
}

const q = (value: string | number) => `"${String(value).replace(/[\r\n]+/g, " ").replace(/"/g, '""')}"`;
const n = (value: number) => String(Number(value.toFixed(8)));

type SymbolRow = { symbol: string; name: string; exchange: string; currency: string | null };
type LotRow = { symbol: string; type: "BUY" | "SELL"; shares: number; price: number; commission: number; traded_at: string; notes: string; source: string; external_id: string | null };

export function lastImportedPortfolio() {
  const row = db.prepare("SELECT summary_json FROM import_log ORDER BY id DESC LIMIT 1").get() as { summary_json: string } | undefined;
  try { return (JSON.parse(row?.summary_json || "{}").portfolios as string[] | undefined)?.[0] || DEFAULT_PORTFOLIO; } catch { return DEFAULT_PORTFOLIO; }
}

export function buildMspCsv(opts: { timeZone?: string; portfolio?: string; includeWatchOnly?: boolean; symbols?: string[] } = {}) {
  const timeZone = validTimeZone(opts.timeZone);
  const portfolio = (opts.portfolio || "").trim() || lastImportedPortfolio();
  const includeWatch = opts.includeWatchOnly !== false;
  const only = opts.symbols?.length ? new Set(opts.symbols) : null;

  const symbols = (db.prepare("SELECT symbol, name, exchange, currency FROM symbols").all() as SymbolRow[]).filter(row => !only || only.has(row.symbol));
  const lots = db.prepare("SELECT symbol, type, shares, price, commission, traded_at, notes, source, external_id FROM lots ORDER BY traded_at, id").all() as LotRow[];
  const bySymbol = new Map<string, LotRow[]>();
  for (const lot of lots) bySymbol.set(lot.symbol, [...(bySymbol.get(lot.symbol) || []), lot]);

  // Symbols with transactions first: imported ones keep their original MSP row order (MSP lists symbols in the order
  // they were added), symbols added in PulseWatch follow in order of first trade; then watch-only ones alphabetically.
  const csvOrder = (symbol: string) => Math.min(...bySymbol.get(symbol)!.map(lot => (lot.source === "csv" && /^\d+$/.test(lot.external_id || "") ? Number(lot.external_id) : Infinity)));
  const traded = symbols.filter(row => bySymbol.has(row.symbol))
    .sort((a, b) => (csvOrder(a.symbol) - csvOrder(b.symbol) || 0)
      || bySymbol.get(a.symbol)![0].traded_at.localeCompare(bySymbol.get(b.symbol)![0].traded_at) || a.symbol.localeCompare(b.symbol));
  const watch = includeWatch ? symbols.filter(row => !bySymbol.has(row.symbol)).sort((a, b) => a.symbol.localeCompare(b.symbol)) : [];

  const lines = [`${MSP_HEADER}${PAD}`, ""];
  let id = 0; let transactions = 0;
  for (const row of [...traded, ...watch]) {
    const common = [q(mspSymbol(row.symbol)), q(row.name || row.symbol), "", q(mspExchange(row.exchange)), q(portfolio), q(row.currency || "USD")];
    lines.push([q(++id), ...common, "", "", "", "", "", "", "", "", "", "", "", ""].join(","));
    for (const lot of bySymbol.get(row.symbol) || []) {
      const { date, time } = mspDateTime(lot.traded_at, timeZone);
      lines.push([q(++id), ...common, q(n(lot.shares)), q(n(lot.price)), q(n(lot.commission || 0)), q(date), q(time), "", "", q(lot.type === "SELL" ? "Sell" : "Buy"), "", "", lot.notes ? q(lot.notes) : "", ""].join(","));
      transactions += 1;
    }
    lines.push(PAD);
  }
  return { csv: `${lines.join("\n")}\n`, symbols: traded.length + watch.length, transactions, portfolio, timeZone };
}
