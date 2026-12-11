import { useEffect, useState } from "react";
import { api } from "../api.ts";
import { dateTime, money, signedMoney, tone } from "../format.ts";
import { Dialog, Icon, InfoTip } from "./ui.tsx";

type Notify = (text: string, kind?: "error" | "success" | "ai") => void;
type Entry = {
  id: number; kind: "deposit" | "withdrawal" | "buy" | "sell" | "set"; amount: number | null; balance: number;
  symbol: string | null; at: string; note: string; createdAt: number; linked: boolean;
};

const KIND_LABEL: Record<Entry["kind"], string> = { deposit: "Deposit", withdrawal: "Withdrawal", buy: "Buy", sell: "Sale proceeds", set: "Balance set" };
const toLocalInput = (iso: string) => { const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16); };

/**
 * Cash in the brokerage account. Default: record a deposit / withdrawal (a transaction, so every change is accounted
 * for). Overwriting the balance directly is possible but greyed out until explicitly enabled.
 */
export function CashDialog({ onClose, notify, onOpenSymbol }: { onClose: () => void; notify: Notify; onOpenSymbol?: (symbol: string) => void }) {
  const [data, setData] = useState<{ balance: number; history: Entry[] } | null>(null);
  const [kind, setKind] = useState<"deposit" | "withdrawal">("deposit");
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(toLocalInput(new Date().toISOString()));
  const [note, setNote] = useState("");
  const [overwrite, setOverwrite] = useState(false);
  const [newBalance, setNewBalance] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () => api<{ balance: number; history: Entry[] }>("/api/cash").then(value => { setData(value); setNewBalance(String(value.balance)); }).catch(err => notify((err as Error).message, "error"));
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!data) return null;

  const value = Number(amount.replace(",", "."));
  const target = Number(newBalance.replace(",", "."));
  const after = overwrite ? target : data.balance + (kind === "deposit" ? value : -value);
  const valid = overwrite ? Number.isFinite(target) && newBalance.trim() !== "" : value > 0;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      const body = overwrite
        ? { kind: "set", amount: target, note: note || "Balance set manually" }
        : { kind, amount: value, at: new Date(date).toISOString(), note };
      const result = await api<{ balance: number }>("/api/cash", { method: "POST", json: body });
      notify(overwrite ? `Cash balance set to ${money(result.balance)}` : `${kind === "deposit" ? "Deposit" : "Withdrawal"} of ${money(value)} recorded · cash ${money(result.balance)}`, "success");
      setAmount(""); setNote(""); setOverwrite(false);
      await load();
    } catch (err) { notify((err as Error).message, "error"); }
    finally { setBusy(false); }
  };
  const remove = async (entry: Entry) => {
    if (!confirm(`Delete this ${KIND_LABEL[entry.kind].toLowerCase()} (${entry.kind === "set" ? money(entry.balance) : signedMoney(entry.amount)})?`)) return;
    try { await api(`/api/cash/${entry.id}`, { method: "DELETE" }); await load(); }
    catch (err) { notify((err as Error).message, "error"); }
  };

  return (
    <Dialog title={<>Cash · brokerage account</>} subtitle="Counted in the portfolio value and used by AInalyze for buy / reinvest suggestions" onClose={onClose}>
      <section className="card card-pad" style={{ display: "grid", gap: 14 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 14, flexWrap: "wrap" }}>
          <div className="kpi-value num" style={{ fontSize: "2em" }}>{money(data.balance)}</div>
          <span className="faint">available cash</span>
          <InfoTip title="How cash is tracked" text={<>Cash is a ledger: every deposit, withdrawal, buy paid from cash and sale kept as cash is recorded, so you can see how the balance came about.{"\n\n"}Trades: in a symbol's transactions, a buy can be <b>paid from cash</b> (default) or externally; a sale can <b>keep the proceeds as cash</b> (default) or withdraw them.{"\n\n"}CSV imports (Merge or Rebuild) never change the cash balance.{"\n\n"}<b>Overwrite</b> sets the balance to what your broker shows, without a transaction. Later entries add to it; editing older trades then no longer changes the balance.</>} />
        </div>

        <div style={{ display: "grid", gap: 10, opacity: overwrite ? 0.45 : 1 }} aria-disabled={overwrite}>
          <div className="seg" role="tablist" style={{ justifySelf: "start" }}>
            {(["deposit", "withdrawal"] as const).map(option => (
              <button key={option} type="button" className={kind === option ? "active" : ""} disabled={overwrite} onClick={() => setKind(option)}>{option === "deposit" ? "Deposit (credit)" : "Withdraw (debit)"}</button>
            ))}
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 2fr", gap: 10 }}>
            <label className="field">Amount (USD)<input className="input" inputMode="decimal" value={amount} disabled={overwrite} onChange={event => setAmount(event.target.value)} placeholder="0.00" autoFocus /></label>
            <label className="field">Date<input className="input" type="datetime-local" value={date} disabled={overwrite} onChange={event => setDate(event.target.value)} /></label>
            <label className="field">Note (optional)<input className="input" value={note} disabled={overwrite} onChange={event => setNote(event.target.value)} placeholder="e.g. monthly top-up, dividend, fee" /></label>
          </div>
        </div>

        <label style={{ display: "flex", gap: 8, alignItems: "center", fontSize: "0.92em", cursor: "pointer" }}>
          <input type="checkbox" checked={overwrite} onChange={event => setOverwrite(event.target.checked)} />
          Overwrite the balance instead (no deposit / withdrawal recorded)
        </label>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 10, opacity: overwrite ? 1 : 0.45 }} aria-disabled={!overwrite}>
          <label className="field">New balance (USD)<input className="input" inputMode="decimal" value={newBalance} disabled={!overwrite} onChange={event => setNewBalance(event.target.value)} /></label>
          <label className="field">Reason (optional)<input className="input" value={overwrite ? note : ""} disabled={!overwrite} onChange={event => setNote(event.target.value)} placeholder="e.g. matched to broker statement" /></label>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <span className="faint">Balance after: <b className={`num ${after < 0 ? "down" : ""}`}>{valid ? money(after) : "—"}</b>{valid && !overwrite ? <span className={tone(after - data.balance)}> ({signedMoney(after - data.balance)})</span> : null}</span>
          <div className="topbar-spacer" />
          <button className="btn primary" disabled={!valid || busy} onClick={() => void submit()}>{overwrite ? "Set balance" : kind === "deposit" ? "Record deposit" : "Record withdrawal"}</button>
        </div>
      </section>

      <section className="card card-pad" style={{ display: "grid", gap: 8 }}>
        <div className="card-title">History</div>
        {data.history.length === 0 ? <div className="faint">No cash entries yet. Record a deposit, or set the balance your broker shows.</div> : (
          <div style={{ maxHeight: 340, overflow: "auto" }}>
            <table className="mini-table">
              <thead><tr><th>Date</th><th>Type</th><th>Details</th><th style={{ textAlign: "right" }}>Amount</th><th style={{ textAlign: "right" }}>Balance</th><th /></tr></thead>
              <tbody>
                {data.history.map(entry => (
                  <tr key={entry.id}>
                    <td className="faint nowrap">{dateTime(entry.at)}</td>
                    <td className="nowrap">{KIND_LABEL[entry.kind]}</td>
                    <td className="muted">
                      {entry.symbol && onOpenSymbol ? <button className="btn ghost sm" style={{ padding: "0 4px", height: 20 }} onClick={() => onOpenSymbol(entry.symbol!)}>{entry.symbol}</button> : entry.symbol}
                      {entry.note && entry.symbol ? " · " : ""}{entry.note}{entry.symbol && !entry.linked ? <span className="faint"> (trade since removed by an import)</span> : null}
                    </td>
                    <td className={`num nowrap ${entry.kind === "set" ? "" : tone(entry.amount)}`} style={{ textAlign: "right" }}>{entry.kind === "set" ? <span className="faint">set</span> : signedMoney(entry.amount)}</td>
                    <td className="num nowrap" style={{ textAlign: "right" }}>{money(entry.balance)}</td>
                    <td style={{ width: 34 }}>
                      {entry.linked
                        ? <span className="faint" title="Part of a trade: change it in the symbol's transactions"><Icon name="link" size={13} /></span>
                        : <button className="btn icon sm ghost" onClick={() => void remove(entry)} aria-label="Delete entry" title="Delete this entry"><Icon name="trash" size={13} /></button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </Dialog>
  );
}

export type Move = { from: string; to: string; amountUsd: number };

/** AI-suggested money movements as chips: "AKAM → MSFT $2,500", "AKAM → Cash $1,500". */
export function Moves({ moves, onOpen }: { moves?: Move[] | null; onOpen?: (symbol: string) => void }) {
  if (!moves?.length) return null;
  const name = (ticker: string) => (ticker === "CASH" ? <span className="faint">Cash</span> : onOpen
    ? <b role="button" tabIndex={0} style={{ cursor: "pointer" }} onClick={event => { event.stopPropagation(); onOpen(ticker); }}>{ticker}</b>
    : <b>{ticker}</b>);
  return (
    <div className="moves">
      {moves.map((move, index) => (
        <span key={index} className="move" title={`Move ${money(move.amountUsd)} from ${move.from === "CASH" ? "cash" : move.from} to ${move.to === "CASH" ? "cash" : move.to}`}>
          {name(move.from)} → {name(move.to)} <span className="num">{money(move.amountUsd, 0)}</span>
        </span>
      ))}
    </div>
  );
}
