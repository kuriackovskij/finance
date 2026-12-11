import { useEffect, useMemo, useRef, useState } from "react";
import { api, type Item } from "../api.ts";
import { money, pct, price, shares as fmtShares, signedMoney, tone } from "../format.ts";
import { Dialog, Icon } from "./ui.tsx";

/** BUY: cash = paid from the brokerage cash, external = paid from outside. SELL: cash = proceeds kept, withdraw = taken out, none = not tracked */
type CashMode = "cash" | "external" | "withdraw" | "none";
type Lot = { id: number; symbol: string; type: "BUY" | "SELL"; shares: number; price: number; commission: number; traded_at: string; notes: string; source: string; cash?: CashMode };
type Row = {
  key: string; id?: number; type: "BUY" | "SELL"; shares: string; price: string; commission: string; date: string; notes: string; source: string; cash: CashMode;
  origIso?: string; origDate?: string;
};
type Notify = (text: string, kind?: "error" | "success") => void;

const EPS = 1e-9;
let keySeq = 0;
const nextKey = () => `n${++keySeq}`;

/** ISO (UTC) → value for <input type="datetime-local"> in the browser's time zone. */
function toLocalInput(iso: string) {
  const d = new Date(iso);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function fromLot(lot: Lot): Row {
  const date = toLocalInput(lot.traded_at);
  return {
    key: `l${lot.id}`, id: lot.id, type: lot.type, shares: String(lot.shares), price: String(lot.price), commission: String(lot.commission || 0),
    date, notes: lot.notes || "", source: lot.source, origIso: lot.traded_at, origDate: date,
    cash: lot.cash ?? (lot.type === "BUY" ? "external" : "none"),
  };
}

const num = (value: string) => (value.trim() === "" ? NaN : Number(value));
const fingerprint = (rows: Row[]) => JSON.stringify(rows.map(r => [r.id ?? null, r.type, num(r.shares), num(r.price), num(r.commission || "0"), r.date, r.notes, r.cash]));

/** Net effect of the rows on the brokerage cash (same rules as server/cash.ts). */
function cashEffect(rows: Row[]) {
  return rows.reduce((sum, row) => {
    const s = num(row.shares); const p = num(row.price); const c = num(row.commission || "0") || 0;
    if (!(s > 0) || !(p >= 0)) return sum;
    if (row.type === "BUY" && row.cash === "cash") return sum - (s * p + c);
    if (row.type === "SELL" && row.cash === "cash") return sum + (s * p - c);
    return sum; // external buy, withdrawn or untracked sale: no net change
  }, 0);
}
const CASH_OPTIONS: Record<"BUY" | "SELL", Array<[CashMode, string, string]>> = {
  BUY: [["cash", "From cash", "Paid from the cash in the brokerage account (cash goes down)"], ["external", "Paid externally", "New money from outside; the brokerage cash is not touched"]],
  SELL: [["cash", "Keep as cash", "Proceeds stay in the brokerage account for reinvestment (cash goes up)"], ["withdraw", "Withdraw", "Proceeds are taken out of the account (recorded as sale + withdrawal)"]],
};

type Calc = {
  shares: number; avgCost: number; costBasis: number; realized: number; count: number;
  running: Map<string, number>; errors: Map<string, string>;
};

/** Same average-cost method as the server (server/portfolio.ts) so the preview matches what will be saved. */
function calculate(rows: Row[]): Calc {
  const errors = new Map<string, string>();
  const running = new Map<string, number>();
  for (const row of rows) {
    const s = num(row.shares); const p = num(row.price); const c = num(row.commission || "0");
    if (!(s > 0)) errors.set(row.key, "Shares must be greater than 0");
    else if (!(p >= 0)) errors.set(row.key, "Enter a price");
    else if (!(c >= 0)) errors.set(row.key, "Commission can't be negative");
    else if (!row.date || Number.isNaN(new Date(row.date).getTime())) errors.set(row.key, "Enter a date");
  }
  const ordered = rows.filter(row => !errors.has(row.key)).map((row, index) => ({ row, index }))
    .sort((a, b) => new Date(a.row.date).getTime() - new Date(b.row.date).getTime() || (a.row.type === b.row.type ? 0 : a.row.type === "BUY" ? -1 : 1) || a.index - b.index);
  let held = 0; let cost = 0; let realized = 0;
  for (const { row } of ordered) {
    const s = num(row.shares); const p = num(row.price); const c = num(row.commission || "0");
    if (row.type === "BUY") { held += s; cost += s * p + c; }
    else {
      if (s > held + EPS) errors.set(row.key, `Sells ${fmtShares(s)} but only ${fmtShares(held)} held at that date`);
      const qty = Math.min(s, held); const avg = held > EPS ? cost / held : 0;
      realized += qty * (p - avg) - c; cost -= qty * avg; held -= qty;
      if (held < EPS) { held = 0; cost = 0; }
    }
    running.set(row.key, held);
  }
  return { shares: held, avgCost: held > EPS ? cost / held : 0, costBasis: cost, realized, count: rows.length, running, errors };
}

/**
 * Inline spreadsheet-style editor for all transactions of one symbol.
 * Everything is edited locally with a live before → after preview and saved atomically (PUT /api/symbols/:symbol/lots).
 */
export function TransactionEditor({ item, notify, onSaved, onDirtyChange, autoAdd }: {
  item: Item; notify: Notify; onSaved?: () => void; onDirtyChange?: (dirty: boolean) => void; autoAdd?: boolean;
}) {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [initial, setInitial] = useState<{ fp: string; calc: Calc; cashEffect: number; cash: number } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tableRef = useRef<HTMLDivElement>(null);
  const endpoint = `/api/symbols/${encodeURIComponent(item.symbol)}/lots`;
  const quote = item.quote?.price;

  const load = async () => {
    try {
      const [lots, cash] = await Promise.all([api<Lot[]>(endpoint), api<{ balance: number }>("/api/cash")]);
      const loaded = lots.map(fromLot).reverse(); // oldest first reads naturally with the running position
      setInitial({ fp: fingerprint(loaded), calc: calculate(loaded), cashEffect: cashEffect(loaded), cash: cash.balance });
      setRows(autoAdd && loaded.length === 0 ? [blankRow("BUY")] : loaded);
      setError(null);
    } catch (err) { notify((err as Error).message, "error"); }
  };
  useEffect(() => { void load(); }, [item.symbol]); // eslint-disable-line react-hooks/exhaustive-deps

  const calc = useMemo(() => calculate(rows || []), [rows]);
  const dirty = Boolean(rows && initial && fingerprint(rows) !== initial.fp);
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty, onDirtyChange]);

  function blankRow(type: "BUY" | "SELL"): Row {
    return {
      key: nextKey(), type, shares: "", price: quote ? String(Number(quote.toFixed(2))) : "", commission: "0",
      date: toLocalInput(new Date().toISOString()), notes: "", source: "manual", cash: "cash",
    };
  }
  const update = (key: string, patch: Partial<Row>) => setRows(current => current!.map(row => (row.key === key ? { ...row, ...patch } : row)));
  const remove = (key: string) => setRows(current => current!.filter(row => row.key !== key));
  const add = (type: "BUY" | "SELL") => {
    const row = blankRow(type);
    if (type === "SELL" && calc.shares > 0) row.shares = String(calc.shares);
    setRows(current => [...(current || []), row]);
    requestAnimationFrame(() => tableRef.current?.querySelector<HTMLInputElement>(`[data-key="${row.key}"] input[data-field="shares"]`)?.focus());
  };
  const duplicate = (row: Row) => setRows(current => {
    const index = current!.findIndex(r => r.key === row.key);
    const copy: Row = { ...row, key: nextKey(), id: undefined, source: "manual", origIso: undefined, origDate: undefined };
    return [...current!.slice(0, index + 1), copy, ...current!.slice(index + 1)];
  });

  const save = async () => {
    if (!rows || saving) return;
    if (calc.errors.size) { setError("Fix the highlighted rows first."); return; }
    setSaving(true); setError(null);
    try {
      const body = {
        lots: rows.map(row => ({
          id: row.id, type: row.type, shares: num(row.shares), price: num(row.price), commission: num(row.commission || "0"), notes: row.notes, cash: row.cash,
          // keep the exact original timestamp (seconds) unless the user changed the date
          tradedAt: row.origIso && row.date === row.origDate ? row.origIso : new Date(row.date).toISOString(),
        })),
      };
      const result = await api<{ transactions: number; shares: number; avgCost: number }>(endpoint, { method: "PUT", json: body });
      notify(`${item.symbol}: ${result.transactions} transaction${result.transactions === 1 ? "" : "s"} saved · ${fmtShares(result.shares)} sh @ ${price(result.avgCost)}`, "success");
      await load();
      onSaved?.();
    } catch (err) { setError((err as Error).message); }
    finally { setSaving(false); }
  };

  const onKeyDown = (event: React.KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") { event.preventDefault(); void save(); }
  };

  if (!rows || !initial) return <div className="empty">Loading transactions…</div>;
  const before = initial.calc;
  const unrealized = (c: Calc) => (quote && c.shares > 0 ? c.shares * quote - c.costBasis : null);

  return (
    <div className="tx-editor" onKeyDown={onKeyDown}>
      <div className="tx-preview">
        <PreviewStat label="Transactions" before={String(before.count)} after={String(calc.count)} changed={before.count !== calc.count} />
        <PreviewStat label="Shares" before={fmtShares(before.shares)} after={fmtShares(calc.shares)} changed={Math.abs(before.shares - calc.shares) > EPS} />
        <PreviewStat label="Avg price" before={before.shares ? price(before.avgCost) : "—"} after={calc.shares ? price(calc.avgCost) : "—"} changed={Math.abs(before.avgCost - calc.avgCost) > 1e-6} />
        <PreviewStat label="Cost basis" before={money(before.costBasis)} after={money(calc.costBasis)} changed={Math.abs(before.costBasis - calc.costBasis) > 0.005} />
        <PreviewStat label="Unrealized" before={signedMoney(unrealized(before))} after={signedMoney(unrealized(calc))} afterClass={tone(unrealized(calc))} changed={unrealized(before) !== unrealized(calc)}
          sub={quote && calc.shares > 0 ? `${pct((quote / calc.avgCost - 1) * 100)} at ${price(quote)}` : undefined} />
        <PreviewStat label="Realized" before={signedMoney(before.realized)} after={signedMoney(calc.realized)} afterClass={tone(calc.realized)} changed={Math.abs(before.realized - calc.realized) > 0.005} />
        {(() => {
          const delta = cashEffect(rows) - initial.cashEffect;
          return <PreviewStat label="Cash balance" before={money(initial.cash)} after={money(initial.cash + delta)} afterClass={initial.cash + delta < 0 ? "down" : ""} changed={Math.abs(delta) > 0.005}
            sub={Math.abs(delta) > 0.005 ? undefined : "brokerage account"} />;
        })()}
      </div>

      <div className="tx-grid-wrap" ref={tableRef}>
        <table className="tx-grid">
          <thead>
            <tr>
              <th style={{ width: 34 }}>#</th>
              <th style={{ width: 196 }}>Date & time</th>
              <th style={{ width: 104 }}>Type</th>
              <th className="r" style={{ width: 130 }}>Shares</th>
              <th className="r" style={{ width: 130 }}>Price</th>
              <th className="r" style={{ width: 104 }}>Commission</th>
              <th className="r" style={{ width: 120 }}>Total</th>
              <th className="r" style={{ width: 110 }}>Position</th>
              <th style={{ width: 150 }} title="How the trade affects the cash in the brokerage account">Cash</th>
              <th>Notes</th>
              <th style={{ width: 70 }} />
            </tr>
          </thead>
          <tbody>
            {rows.map((row, index) => {
              const s = num(row.shares); const p = num(row.price); const c = num(row.commission || "0") || 0;
              const total = s > 0 && p >= 0 ? s * p + (row.type === "BUY" ? c : -c) : null;
              const err = calc.errors.get(row.key);
              const isNew = row.id === undefined;
              const changed = !isNew && initialRowChanged(row, initial.fp);
              return (
                <tr key={row.key} data-key={row.key} className={`${err ? "invalid" : ""} ${isNew ? "new" : changed ? "changed" : ""}`} title={err}>
                  <td className="faint">{index + 1}</td>
                  <td><input className="cell" type="datetime-local" value={row.date} onChange={e => update(row.key, { date: e.target.value })} aria-label="Date and time" /></td>
                  <td>
                    <div className="tx-type">
                      {(["BUY", "SELL"] as const).map(type => (
                        <button key={type} type="button" className={row.type === type ? `on ${type.toLowerCase()}` : ""} onClick={() => update(row.key, { type, cash: CASH_OPTIONS[type].some(([mode]) => mode === row.cash) || (type === "SELL" && row.cash === "none") ? row.cash : "cash" })}>{type === "BUY" ? "Buy" : "Sell"}</button>
                      ))}
                    </div>
                  </td>
                  <td><input className="cell r" data-field="shares" inputMode="decimal" value={row.shares} placeholder="0" onChange={e => update(row.key, { shares: e.target.value.replace(",", ".") })} aria-label="Shares" /></td>
                  <td><input className="cell r" inputMode="decimal" value={row.price} placeholder="0.00" onChange={e => update(row.key, { price: e.target.value.replace(",", ".") })} aria-label="Price per share" /></td>
                  <td><input className="cell r" inputMode="decimal" value={row.commission} placeholder="0" onChange={e => update(row.key, { commission: e.target.value.replace(",", ".") })} aria-label="Commission" /></td>
                  <td className="r num">{total === null ? <span className="faint">—</span> : money(total)}</td>
                  <td className="r num">{calc.running.has(row.key) ? fmtShares(calc.running.get(row.key)!) : <span className="faint">—</span>}</td>
                  <td>
                    <select className={`cell tx-cash ${row.cash}`} value={row.cash} onChange={e => update(row.key, { cash: e.target.value as CashMode })} aria-label="Cash" title={CASH_OPTIONS[row.type].find(([mode]) => mode === row.cash)?.[2] ?? "Imported sale: proceeds are not tracked in the cash balance"}>
                      {CASH_OPTIONS[row.type].map(([mode, label, tip]) => <option key={mode} value={mode} title={tip}>{label}</option>)}
                      {row.type === "SELL" && row.cash === "none" && <option value="none">Not tracked</option>}
                    </select>
                  </td>
                  <td><input className="cell" value={row.notes} placeholder={row.source !== "manual" ? `from ${row.source}` : ""} onChange={e => update(row.key, { notes: e.target.value })} aria-label="Notes" /></td>
                  <td className="r nowrap">
                    <button className="btn icon sm ghost" onClick={() => duplicate(row)} title="Duplicate row" aria-label="Duplicate"><Icon name="plus" size={14} /></button>
                    <button className="btn icon sm ghost" onClick={() => remove(row.key)} title="Delete row" aria-label="Delete"><Icon name="trash" size={14} /></button>
                  </td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={11} className="empty" style={{ padding: 28 }}>No transactions — {item.symbol} is watch-only. Add a buy to turn it into a holding.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="tx-actions">
        <button className="btn sm" onClick={() => add("BUY")}><Icon name="plus" size={14} /> Add buy</button>
        <button className="btn sm" onClick={() => add("SELL")} disabled={calc.shares <= 0}><Icon name="plus" size={14} /> Add sell</button>
        <span className="faint tx-hint">Rows are applied in date order (average-cost method). Sources: CSV import / manual. A Merge re-import replaces this symbol's transactions.</span>
        <div className="topbar-spacer" />
        {error && <span className="neg" style={{ fontSize: "0.9em" }}>{error}</span>}
        {!error && calc.errors.size > 0 && <span className="neg" style={{ fontSize: "0.9em" }}>{calc.errors.size} row{calc.errors.size > 1 ? "s need" : " needs"} attention</span>}
        {dirty && <button className="btn sm ghost" onClick={() => void load()} disabled={saving}>Discard</button>}
        <button className="btn sm primary" onClick={() => void save()} disabled={!dirty || saving || calc.errors.size > 0} title="Save (Ctrl/⌘ + S)">{saving ? "Saving…" : "Save changes"}</button>
      </div>
    </div>
  );
}

/** Whether a persisted row differs from what was loaded (used to highlight edited rows). */
function initialRowChanged(row: Row, fp: string) {
  const loaded = (JSON.parse(fp) as Array<[number | null, string, number, number, number, string, string, string]>).find(entry => entry[0] === row.id);
  if (!loaded) return false;
  return JSON.stringify(loaded) !== JSON.stringify([row.id ?? null, row.type, num(row.shares), num(row.price), num(row.commission || "0"), row.date, row.notes, row.cash]);
}

function PreviewStat({ label, before, after, changed, afterClass, sub }: { label: string; before: string; after: string; changed: boolean; afterClass?: string; sub?: string }) {
  return (
    <div className={`tx-stat${changed ? " changed" : ""}`}>
      <div className="l">{label}</div>
      <div className={`v num ${afterClass || ""}`}>{after}</div>
      <div className="s">{changed ? <>was <span className="num">{before}</span></> : sub || "unchanged"}</div>
    </div>
  );
}

/** Modal wrapper used from the main table's edit button. */
export function TransactionDialog({ item, notify, onClose }: { item: Item; notify: Notify; onClose: () => void }) {
  const dirty = useRef(false);
  const close = () => { if (!dirty.current || confirm("Discard unsaved transaction changes?")) onClose(); };
  return (
    <Dialog wide title={<>Edit transactions · {item.symbol}</>} subtitle={item.name} onClose={close}>
      <TransactionEditor item={item} notify={notify} autoAdd onDirtyChange={value => { dirty.current = value; }} />
    </Dialog>
  );
}
