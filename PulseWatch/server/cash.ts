/**
 * Cash in the brokerage account, kept as a ledger for accountability:
 *   deposit / withdrawal  manual money in / out (withdrawal also records sale proceeds taken out)
 *   buy / sell            linked to a trade (lot): paid from cash / proceeds kept as cash
 *   set                   manual overwrite of the balance ("the account shows $X now")
 * Balance = entries in entry order; a 'set' resets the running balance. CSV imports never touch the ledger.
 */
import { db } from "./db.ts";

export type CashKind = "deposit" | "withdrawal" | "buy" | "sell" | "set";
/** How a trade affects cash. BUY: cash | external. SELL: cash (keep proceeds) | withdraw | none (not tracked). */
export type LotCashMode = "cash" | "external" | "withdraw" | "none";

type Row = { id: number; kind: CashKind; amount: number | null; balance: number | null; lot_id: number | null; symbol: string | null; at: string; note: string; created_at: number };

const round = (value: number) => Math.round(value * 100) / 100;

export function cashEntries(): Row[] {
  return db.prepare("SELECT id, kind, amount, balance, lot_id, symbol, at, note, created_at FROM cash_ledger ORDER BY id").all() as Row[];
}

export function cashBalance(): number {
  let balance = 0;
  for (const row of cashEntries()) balance = row.kind === "set" ? (row.balance ?? 0) : balance + (row.amount ?? 0);
  return round(balance);
}

/** Newest first, each with the balance after it. */
export function cashHistory(limit = 200) {
  let balance = 0;
  const out = cashEntries().map(row => {
    balance = row.kind === "set" ? (row.balance ?? 0) : balance + (row.amount ?? 0);
    return { id: row.id, kind: row.kind, amount: row.amount, balance: round(balance), symbol: row.symbol, lotId: row.lot_id, at: row.at, note: row.note, createdAt: row.created_at, linked: row.lot_id !== null };
  });
  return out.reverse().slice(0, limit);
}

function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

/** Manual deposit / withdrawal (amount > 0) or overwrite ('set', amount = the new balance). */
export function addCashEntry(input: { kind: unknown; amount: unknown; at?: unknown; note?: unknown }) {
  const kind = String(input.kind);
  const amount = Number(input.amount);
  if (!["deposit", "withdrawal", "set"].includes(kind)) throw httpError(400, "kind must be deposit, withdrawal or set");
  if (!Number.isFinite(amount) || (kind !== "set" && !(amount > 0)) || Math.abs(amount) > 1e12) throw httpError(400, kind === "set" ? "Enter the new balance" : "Enter an amount greater than 0");
  const at = input.at ? new Date(String(input.at)) : new Date();
  if (Number.isNaN(at.getTime())) throw httpError(400, "Invalid date");
  const note = String(input.note ?? "").slice(0, 500);
  const info = kind === "set"
    ? db.prepare("INSERT INTO cash_ledger(kind, amount, balance, at, note, created_at) VALUES('set', NULL, ?, ?, ?, ?)").run(round(amount), at.toISOString(), note, Date.now())
    : db.prepare("INSERT INTO cash_ledger(kind, amount, at, note, created_at) VALUES(?, ?, ?, ?, ?)").run(kind, round(kind === "deposit" ? amount : -amount), at.toISOString(), note, Date.now());
  return Number(info.lastInsertRowid);
}

/** Manual entries can be deleted; entries of a trade change with the trade (transaction editor). */
export function deleteCashEntry(id: number) {
  const row = db.prepare("SELECT lot_id FROM cash_ledger WHERE id = ?").get(id) as { lot_id: number | null } | undefined;
  if (!row) throw httpError(404, "Cash entry not found");
  if (row.lot_id !== null) throw httpError(409, "This entry belongs to a trade: change it in the symbol's transactions");
  db.prepare("DELETE FROM cash_ledger WHERE id = ?").run(id);
}

export function lotCashModes(lotIds: number[]): Map<number, LotCashMode> {
  const out = new Map<number, LotCashMode>();
  if (!lotIds.length) return out;
  const rows = db.prepare(`SELECT lot_id, kind FROM cash_ledger WHERE lot_id IN (${lotIds.map(() => "?").join(",")})`).all(...lotIds) as Array<{ lot_id: number; kind: CashKind }>;
  const kinds = new Map<number, Set<CashKind>>();
  for (const row of rows) kinds.set(row.lot_id, (kinds.get(row.lot_id) ?? new Set()).add(row.kind));
  for (const id of lotIds) {
    const k = kinds.get(id);
    out.set(id, k?.has("withdrawal") ? "withdraw" : k?.has("buy") || k?.has("sell") ? "cash" : "none");
  }
  return out;
}

type Lot = { id: number; symbol: string; type: string; shares: number; price: number; commission: number; traded_at: string };

/**
 * Makes a trade's cash entries match the trade and the chosen mode, updating entries in place (they keep their place in
 * the ledger). mode undefined = keep the current mode (e.g. only the price was corrected).
 */
export function syncLotCash(lot: Lot, mode?: LotCashMode) {
  const current = lotCashModes([lot.id]).get(lot.id)!;
  let effective = mode ?? current;
  if (lot.type === "BUY" && effective === "withdraw") effective = "cash";
  if (lot.type === "BUY" && effective === "none") effective = "external";
  const gross = lot.shares * lot.price;
  const wanted = new Map<CashKind, number>();
  if (lot.type === "BUY" && effective === "cash") wanted.set("buy", -round(gross + lot.commission));
  if (lot.type === "SELL" && (effective === "cash" || effective === "withdraw")) wanted.set("sell", round(gross - lot.commission));
  if (lot.type === "SELL" && effective === "withdraw") wanted.set("withdrawal", -round(gross - lot.commission));
  const existing = db.prepare("SELECT id, kind FROM cash_ledger WHERE lot_id = ?").all(lot.id) as Array<{ id: number; kind: CashKind }>;
  for (const row of existing) {
    if (wanted.has(row.kind)) {
      db.prepare("UPDATE cash_ledger SET amount = ?, symbol = ?, at = ? WHERE id = ?").run(wanted.get(row.kind)!, lot.symbol, lot.traded_at, row.id);
      wanted.delete(row.kind);
    } else db.prepare("DELETE FROM cash_ledger WHERE id = ?").run(row.id);
  }
  const insert = db.prepare("INSERT INTO cash_ledger(kind, amount, lot_id, symbol, at, note, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)");
  const label = `${lot.type === "BUY" ? "Buy" : "Sell"} ${+lot.shares.toFixed(6)} ${lot.symbol} @ ${lot.price}`;
  for (const kind of ["sell", "buy", "withdrawal"] as CashKind[]) {
    if (wanted.has(kind)) insert.run(kind, wanted.get(kind)!, lot.id, lot.symbol, lot.traded_at, kind === "withdrawal" ? `Proceeds withdrawn · ${label}` : label, Date.now());
  }
}

/** Deleting a trade in the editor undoes its cash effect (a mistaken buy gives the money back). */
export function deleteLotCash(lotId: number) {
  db.prepare("DELETE FROM cash_ledger WHERE lot_id = ?").run(lotId);
}

export function parseCashMode(value: unknown): LotCashMode | undefined {
  return ["cash", "external", "withdraw", "none"].includes(String(value)) ? (String(value) as LotCashMode) : undefined;
}
