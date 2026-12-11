import { useMemo, useState, type ReactNode } from "react";
import type { AppState, Item } from "../api.ts";
import { api, usePersistentState } from "../api.ts";
import {
  ACTION_LABEL, compactMoney, compactNumber, date, isNum, money, pct, plainPct, price, shares, signedMoney, tone, ZONE_LABEL, ago,
} from "../format.ts";
import { Change, Flash, Icon, InfoTip, Logo, Range52, RatingBadge, Seg, SignalBars, Sparkline } from "./ui.tsx";

type View = "all" | "favourites" | "holdings" | "watch";
type SortKey = "symbol" | "price" | "day" | "dayValue" | "shares" | "avgCost" | "cost" | "value" | "unrealized" | "unrealizedPct" | "weight" | "range" | "signal" | "rating" | "upside";

const RATING_ORDER: Record<string, number> = { strong_buy: 5, buy: 4, hold: 3, reduce: 2, sell: 1 };

function sortValue(item: Item, key: SortKey): number | string {
  const p = item.position; const q = item.quote;
  switch (key) {
    case "symbol": return item.symbol;
    case "price": return q?.price ?? -Infinity;
    case "day": return q?.changePct ?? -Infinity;
    case "dayValue": return p?.dayChange ?? -Infinity;
    case "shares": return p?.shares ?? 0;
    case "avgCost": return p?.avgCost ?? 0;
    case "cost": return p?.costBasis ?? 0;
    case "value": return p?.value ?? 0;
    case "unrealized": return p?.unrealized ?? -Infinity;
    case "unrealizedPct": return p?.unrealizedPct ?? -Infinity;
    case "weight": return p?.weight ?? 0;
    case "range": {
      const { low52, high52 } = item.technicals;
      return q && isNum(low52) && isNum(high52) && high52 > low52 ? (q.price - low52) / (high52 - low52) : -1;
    }
    case "signal": return item.technicals.signal;
    case "rating": return RATING_ORDER[item.analysis?.rating || ""] ?? 0;
    case "upside": return item.analysis?.upside ?? -Infinity;
  }
}

/** "Claude Code (opus, high effort) via pw-watch · claude-opus-5-5": configured agent name plus the model it reported */
export function researcher(a: { source: string; agent?: string | null; model?: string | null }) {
  if (a.source === "legacy") return "PulseWatch v1 research";
  const parts = [a.agent, a.model && !(a.agent || "").includes(a.model) ? a.model : null].filter(Boolean);
  return parts.join(" · ");
}

export function HoldingsTable({ state, selected, setSelected, onOpen, onEdit, onCash }: {
  state: AppState; selected: Set<string>; setSelected: (next: Set<string>) => void; onOpen: (symbol: string) => void; onEdit: (symbol: string) => void; onCash: () => void;
}) {
  const [view, setView] = usePersistentState<View>("pw.view", "all");
  const [sort, setSort] = usePersistentState<{ key: SortKey; dir: 1 | -1 }>("pw.sort", { key: "value", dir: -1 });
  const [group, setGroup] = usePersistentState<"none" | "sector" | "type">("pw.group", "type");
  const [filter, setFilter] = useState("");
  const [hover, setHover] = useState<{ item: Item; x: number; y: number } | null>(null);

  const rows = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = state.items.filter(item => {
      const held = Boolean(item.position && item.position.shares > 0);
      if (view === "favourites" && !item.pinned) return false;
      if (view === "holdings" && !held) return false;
      if (view === "watch" && held) return false;
      return !q || item.symbol.toLowerCase().includes(q) || item.name.toLowerCase().includes(q) || (item.sector || "").toLowerCase().includes(q);
    });
    return list.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const av = sortValue(a, sort.key); const bv = sortValue(b, sort.key);
      const cmp = typeof av === "string" ? av.localeCompare(String(bv)) : (av as number) - (bv as number);
      return cmp * sort.dir || a.symbol.localeCompare(b.symbol);
    });
  }, [state.items, view, filter, sort]);

  const groups = useMemo(() => {
    if (group === "none") return [{ name: "", rows }];
    const map = new Map<string, Item[]>();
    for (const item of rows) {
      const key = group === "type" ? (item.pinned ? "Favourites" : item.position && item.position.shares > 0 ? "Holdings" : "Watchlist") : item.sector || "Unclassified";
      map.set(key, [...(map.get(key) || []), item]);
    }
    const entries = [...map.entries()];
    const TYPE_ORDER: Record<string, number> = { Favourites: 0, Holdings: 1, Watchlist: 2 };
    if (group === "type") entries.sort((a, b) => TYPE_ORDER[a[0]] - TYPE_ORDER[b[0]]);
    else entries.sort((a, b) => b[1].reduce((sum, item) => sum + (item.position?.value || 0), 0) - a[1].reduce((sum, item) => sum + (item.position?.value || 0), 0));
    return entries.map(([name, list]) => ({ name, rows: list }));
  }, [rows, group]);

  const header = (key: SortKey, label: ReactNode, className = "", tip?: string) => (
    <th className={className} onClick={() => setSort(sort.key === key ? { key, dir: (sort.dir * -1) as 1 | -1 } : { key, dir: key === "symbol" ? 1 : -1 })} aria-sort={sort.key === key ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
      <span style={{ display: "inline-flex", gap: 5, alignItems: "center" }}>
        {label}{tip && <InfoTip text={tip} below />}{sort.key === key && <span className="sort">{sort.dir === 1 ? "↑" : "↓"}</span>}
      </span>
    </th>
  );

  const visibleSymbols = rows.map(item => item.symbol);
  const allChecked = visibleSymbols.length > 0 && visibleSymbols.every(symbol => selected.has(symbol));
  const toggle = (symbol: string) => { const next = new Set(selected); if (next.has(symbol)) next.delete(symbol); else next.add(symbol); setSelected(next); };
  const s = state.summary;
  const phase = state.clock.phase;
  const favCount = state.items.filter(item => item.pinned).length;

  const groupTotals = (list: Item[]) => {
    const held = list.filter(item => item.position && item.position.shares > 0);
    const value = held.reduce((sum, item) => sum + (item.position!.value || 0), 0);
    const cost = held.reduce((sum, item) => sum + item.position!.costBasis, 0);
    const day = held.reduce((sum, item) => sum + (item.position!.dayChange || 0), 0);
    return { count: list.length, value, cost, pnl: value - cost, day, weight: s.totalValue > 0 ? (value / s.totalValue) * 100 : 0 };
  };

  return (
    <div className="card table-card">
      <div className="toolbar">
        <Seg value={view} options={[["all", `All · ${state.items.length}`], ["favourites", `★ Favourites · ${favCount}`], ["holdings", `Holdings · ${s.holdings}`], ["watch", `Watching · ${s.watching}`]]} onChange={setView} />
        <input className="input search" placeholder="Filter symbol, name, sector…" value={filter} onChange={event => setFilter(event.target.value)} />
        <div className="topbar-spacer" />
        <span className="faint" style={{ fontSize: "0.88em" }}>Group</span>
        <Seg value={group} options={[["type", "Type"], ["sector", "Sector"], ["none", "None"]]} onChange={setGroup} />
        {selected.size > 0 && <span className="pill accent">{selected.size} selected <button className="btn ghost sm icon" style={{ height: 20, width: 20 }} onClick={() => setSelected(new Set())} aria-label="Clear selection"><Icon name="x" size={13} /></button></span>}
      </div>
      <div className="table-wrap">
        <table className="grid">
          <thead>
            <tr>
              <th className="cell-check" onClick={event => event.stopPropagation()}>
                <input type="checkbox" checked={allChecked} onChange={() => setSelected(allChecked ? new Set([...selected].filter(symbol => !visibleSymbols.includes(symbol))) : new Set([...selected, ...visibleSymbols]))} aria-label="Select all" />
              </th>
              {header("symbol", "Symbol", "left")}
              {header("price", "Price", "", phase === "regular" ? "Last trade. Real-time when Alpaca is connected." : `Last regular-session price; the orange line shows the ${phase === "premarket" ? "pre-market" : "after-hours"} quote.`)}
              {header("day", "Day", "", "Change vs. previous regular close. Second line: what it means for your position in $.")}
              {header("shares", "Shares", "", "Shares held now. Second line: number of buy/sell transactions — click it to edit them.")}
              {header("avgCost", "Avg price", "", "Average price paid per share across all your buys (incl. commissions, average-cost method). Edit transactions to change it.")}
              {header("cost", "Cost basis", "", "Your invested base value for the open position.")}
              {header("value", "Market value")}
              {header("unrealized", "Unrealized P/L", "", "Market value minus cost basis — the gain/loss you'd realise if you sold now.")}
              {header("weight", "Weight")}
              {header("range", "52-wk range", "center", "Bar = 52-week low→high. White tick = price, blue diamond = your average cost.")}
              <th className="center" style={{ cursor: "default" }}>30-day</th>
              {header("signal", "Tech", "center", "Technical score (−5…+5) from RSI, 50/200-day trend, distance to 20-day average and 52-week position. Hover a symbol for reasons.")}
              {header("rating", "AI view", "", "Latest AInalyze rating, upside to AI fair value, and which researched price zone the price is in now.")}
              <th className="cell-actions" style={{ cursor: "default" }} aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {groups.map(({ name, rows: list }) => {
              const totals = groupTotals(list);
              return [
                name && (
                  <tr key={`g-${name}`} className="group">
                    <td colSpan={15}>
                      <span style={{ display: "flex", gap: 18, alignItems: "center" }}>
                        <span>{name === "Favourites" && <Icon name="star" size={13} className="fav-on" />} {name} <span className="faint">· {totals.count}</span></span>
                        {totals.value > 0 && <span className="num" style={{ textTransform: "none", letterSpacing: 0, fontWeight: 550 }}>
                          {money(totals.value, 0)} <span className="faint">({plainPct(totals.weight)})</span> · <span className={tone(totals.pnl)}>{signedMoney(totals.pnl, 0)}</span> · today <span className={tone(totals.day)}>{signedMoney(totals.day, 0)}</span>
                        </span>}
                      </span>
                    </td>
                  </tr>
                ),
                ...list.map(item => <Row key={item.symbol} item={item} checked={selected.has(item.symbol)} onToggle={() => toggle(item.symbol)} onOpen={() => onOpen(item.symbol)} onEdit={() => onEdit(item.symbol)} onHover={setHover} />),
              ];
            })}
          </tbody>
          {view !== "watch" && view !== "favourites" && s.holdings > 0 && (
            <tfoot>
              <tr className="cash-row">
                <td />
                <td className="left"><button className="btn ghost sm" style={{ paddingLeft: 0 }} onClick={onCash} title="Record a deposit / withdrawal or set the balance"><Icon name="wallet" size={14} /> Cash · brokerage account <Icon name="edit" size={12} /></button></td>
                <td /><td /><td /><td /><td />
                <td><Flash value={s.cash} precision={0}><span className={s.cash < 0 ? "down" : ""}>{money(s.cash, 0)}</span></Flash></td>
                <td />
                <td>{s.totalValue > 0 ? `${s.cashWeight.toFixed(1)}%` : "—"}</td>
                <td colSpan={5} />
              </tr>
              <tr>
                <td />
                <td className="left">Portfolio total</td>
                <td />
                <td><div className="stack2"><Change value={s.dayChangePct} percent /><span className="sub"><Change value={s.dayChange} money digits={0} /></span></div></td>
                <td /><td />
                <td>{money(s.costBasis, 0)}</td>
                <td><Flash value={s.totalValue} precision={0}>{money(s.totalValue, 0)}</Flash></td>
                <td><div className="stack2"><Flash value={s.unrealized} precision={0}><Change value={s.unrealized} money digits={0} /></Flash><span className="sub">{pct(s.unrealizedPct)}</span></div></td>
                <td>100%</td>
                <td colSpan={5} />
              </tr>
            </tfoot>
          )}
        </table>
        {!rows.length && (
          <div className="empty">
            <h3>{state.items.length ? "Nothing matches this filter" : "Your watchlist is empty"}</h3>
            <div>Import a CSV from My Stocks Portfolio or add a symbol with the search box above.</div>
          </div>
        )}
      </div>
      {hover && <HoverCard item={hover.item} x={hover.x} y={hover.y} phase={phase} />}
    </div>
  );
}

function Row({ item, checked, onToggle, onOpen, onEdit, onHover }: { item: Item; checked: boolean; onToggle: () => void; onOpen: () => void; onEdit: () => void; onHover: (value: { item: Item; x: number; y: number } | null) => void }) {
  const p = item.position; const q = item.quote; const t = item.technicals; const a = item.analysis;
  const held = Boolean(p && p.shares > 0);
  const move = (event: React.MouseEvent) => onHover({ item, x: event.clientX, y: event.clientY });
  const txCount = p?.lots ?? 0;
  const edit = (event: React.MouseEvent) => { event.stopPropagation(); onHover(null); onEdit(); };
  return (
    <tr className={checked ? "selected" : ""} onClick={onOpen}>
      <td className="cell-check" onClick={event => { event.stopPropagation(); onToggle(); }}><input type="checkbox" checked={checked} readOnly aria-label={`Select ${item.symbol}`} /></td>
      <td className="left" onMouseMove={move} onMouseLeave={() => onHover(null)}>
        <div className="sym">
          <FavStar symbol={item.symbol} on={item.pinned} />
          <Logo symbol={item.symbol} src={item.logo} />
          <div className="sym-text">
            <span className="sym-ticker">
              {item.symbol}
              {(item.alertAbove || item.alertBelow) && <Icon name="bell" size={12} className="faint" />}
              {!held && <span className="pill" style={{ height: 18, fontSize: "0.7em" }}>Watching</span>}
            </span>
            <span className="sym-name">{item.name}</span>
          </div>
        </div>
      </td>
      <td>
        <div className="stack2">
          <Flash value={q?.price} precision={4}><span style={{ fontWeight: 650 }} className={q?.stale ? "faint" : ""}>{price(q?.price)}</span></Flash>
          {q?.ext ? <span className="ext"><span className="tag">{q.ext.session === "pre" ? "PRE" : "POST"}</span><Flash value={q.ext.price} precision={4}>{price(q.ext.price)}</Flash> <span className={tone(q.ext.change)}>{pct(q.ext.changePct)}</span></span> : <span className="sub">{q ? `prev ${price(q.prevClose)}` : "no quote"}</span>}
        </div>
      </td>
      <td>
        <div className="stack2">
          <Flash value={q?.changePct}><span className={`chg-badge ${tone(q?.changePct)}`}><Change value={q?.changePct} percent /></span></Flash>
          {held && <span className="sub"><Flash value={p!.dayChange} precision={0}><Change value={p!.dayChange} money digits={0} /></Flash></span>}
        </div>
      </td>
      <td>
        <div className="stack2">
          {held ? <span>{shares(p!.shares)}</span> : <span className="faint">—</span>}
          {txCount > 0 && <button className="tx-count" onClick={edit} title="Edit transactions">{txCount} transaction{txCount === 1 ? "" : "s"}</button>}
        </div>
      </td>
      <td style={{ fontWeight: 600 }}>{held ? price(p!.avgCost) : <span className="faint">—</span>}</td>
      <td>{held ? money(p!.costBasis, 0) : <span className="faint">—</span>}</td>
      <td style={{ fontWeight: 650 }}>{held ? <Flash value={p!.value} precision={0}>{money(p!.value, 0)}</Flash> : <span className="faint">—</span>}</td>
      <td>
        {held ? (
          <div className="stack2">
            <Flash value={p!.unrealized} precision={0}><Change value={p!.unrealized} money digits={0} /></Flash>
            <span className={`sub ${tone(p!.unrealizedPct)}`}>{pct(p!.unrealizedPct)}</span>
          </div>
        ) : <span className="faint">—</span>}
      </td>
      <td>{held ? <div className="weight"><span className="num">{plainPct(p!.weight)}</span><span className="bar"><span style={{ width: `${Math.min(100, p!.weight * 3)}%` }} /></span></div> : <span className="faint">—</span>}</td>
      <td className="center"><Range52 low={t.low52} high={t.high52} price={q?.price} cost={held ? p!.avgCost : null} /></td>
      <td className="center"><span style={{ display: "inline-block" }}><Sparkline values={t.sparkline} /></span></td>
      <td className="center"><SignalBars value={t.signal} /></td>
      <td>
        <div className="stack2">
          <RatingBadge rating={a?.rating} legacy={a?.source === "legacy"} />
          {a && <span className="sub" style={{ display: "inline-flex", gap: 6, alignItems: "center", opacity: Date.now() - a.createdAt > 30 * 86400_000 ? 0.55 : 1 }} title={`${Date.now() - a.createdAt > 30 * 86400_000 ? `Research is ${ago(a.createdAt)} old — consider AInalyze` : `Researched ${ago(a.createdAt)}`}${researcher(a) ? ` by ${researcher(a)}` : ""}`}>
            {item.zone && <span className={`zone-dot ${item.zone}`} title={ZONE_LABEL[item.zone]} />}
            {isNum(a.upside) ? <span className={tone(a.upside)}>{pct(a.upside, 0)} to FV</span> : null}
          </span>}
        </div>
      </td>
      <td className="cell-actions">
        <button className="btn icon sm ghost row-edit" onClick={edit} title={txCount ? `Edit ${item.symbol} transactions` : `Add a buy for ${item.symbol}`} aria-label={`Edit ${item.symbol} transactions`}>
          <Icon name={txCount ? "edit" : "plus"} size={15} />
        </button>
      </td>
    </tr>
  );
}

/** One-click favourite toggle (stored as the symbol's `pinned` flag). */
export function FavStar({ symbol, on, size = 15 }: { symbol: string; on: boolean; size?: number }) {
  const [pending, setPending] = useState<boolean | null>(null);
  const shown = pending ?? on;
  const toggle = async (event: React.MouseEvent) => {
    event.stopPropagation();
    setPending(!shown);
    try { await api(`/api/symbols/${encodeURIComponent(symbol)}`, { method: "PATCH", json: { pinned: !shown } }); }
    finally { setTimeout(() => setPending(null), 1500); } // live state arrives over SSE; keep the optimistic value until then
  };
  return (
    <button type="button" className={`fav${shown ? " on" : ""}`} onClick={toggle} aria-pressed={shown} aria-label={shown ? `Remove ${symbol} from favourites` : `Add ${symbol} to favourites`} title={shown ? "Remove from favourites" : "Add to favourites"}>
      <Icon name="star" size={size} className={shown ? "fav-on" : ""} />
    </button>
  );
}

function HoverCard({ item, x, y, phase }: { item: Item; x: number; y: number; phase: string }) {
  const p = item.position; const q = item.quote; const t = item.technicals; const a = item.analysis;
  const held = Boolean(p && p.shares > 0);
  const width = 440;
  const left = x + 24 + width > window.innerWidth ? x - width - 24 : x + 24;
  const top = Math.max(12, Math.min(y - 60, window.innerHeight - 560));
  const row = (label: string, value: ReactNode) => <div><dt>{label}</dt><dd>{value}</dd></div>;
  return (
    <div className="hovercard" style={{ left, top, width }}>
      <div className="hc-head">
        <Logo symbol={item.symbol} src={item.logo} large />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: "1.1em" }}>{item.symbol} <span className="faint" style={{ fontWeight: 500, fontSize: "0.8em" }}>{item.exchange}</span></div>
          <div className="muted" style={{ fontSize: "0.9em", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{item.name}</div>
          {item.sector && <div className="faint" style={{ fontSize: "0.82em" }}>{item.sector}{item.industry ? ` · ${item.industry}` : ""}</div>}
        </div>
        <div style={{ textAlign: "right" }}>
          <div style={{ fontWeight: 700, fontSize: "1.15em" }} className="num">{price(q?.price)}</div>
          <Change value={q?.changePct} percent />
        </div>
      </div>
      {q?.ext && <div className="notice warn" style={{ padding: "7px 10px", marginBottom: 10, fontSize: "0.88em" }}>{q.ext.session === "pre" ? "Pre-market" : "After-hours"} {price(q.ext.price)} <b className={tone(q.ext.change)}>{pct(q.ext.changePct)}</b>{held ? <> · position <b className={tone(p!.extChange)}>{signedMoney(p!.extChange, 0)}</b></> : null}{q.ext.live ? " · live IEX" : " · delayed"}</div>}
      {held ? (
        <dl className="hc-grid" style={{ margin: 0 }}>
          {row("Shares", shares(p!.shares))}
          {row("Avg price", price(p!.avgCost))}
          {row("Cost basis", money(p!.costBasis))}
          {row("Market value", money(p!.value))}
          {row("Unrealized", <span className={tone(p!.unrealized)}>{signedMoney(p!.unrealized)}</span>)}
          {row("Return", <span className={tone(p!.unrealizedPct)}>{pct(p!.unrealizedPct)}</span>)}
          {row("Today", <span className={tone(p!.dayChange)}>{signedMoney(p!.dayChange)}</span>)}
          {row("Weight", plainPct(p!.weight))}
          {p!.realized ? row("Realized", <span className={tone(p!.realized)}>{signedMoney(p!.realized)}</span>) : null}
          {row("First buy", date(p!.firstBuy))}
          {row("Transactions", p!.lots)}
          {isNum(t.high52) && isNum(p!.avgCost) && row("Cost vs 52w hi", pct((p!.avgCost / t.high52 - 1) * 100, 1))}
        </dl>
      ) : <div className="muted" style={{ fontSize: "0.9em" }}>Watch-only — no shares held. Added {ago(item.addedAt)}.</div>}
      <div className="hc-section">
        <h5>Market</h5>
        <dl className="hc-grid" style={{ margin: 0 }}>
          {row("Prev close", price(q?.prevClose))}
          {row("Day range", q?.low && q?.high ? `${price(q.low)} – ${price(q.high)}` : "—")}
          {row("52-wk", isNum(t.low52) ? `${price(t.low52)} – ${price(t.high52)}` : "—")}
          {row("Volume", compactNumber(q?.volume))}
          {row("Mkt cap", compactMoney(item.marketCap))}
          {row("Earnings", item.nextEarnings ? date(item.nextEarnings) : "—")}
          {row("1M / 3M", <>{<span className={tone(t.perf["1M"])}>{pct(t.perf["1M"], 1)}</span>} / <span className={tone(t.perf["3M"])}>{pct(t.perf["3M"], 1)}</span></>)}
          {row("YTD / 1Y", <><span className={tone(t.perf.YTD)}>{pct(t.perf.YTD, 1)}</span> / <span className={tone(t.perf["1Y"])}>{pct(t.perf["1Y"], 1)}</span></>)}
          {row("RSI 14", isNum(t.rsi14) ? t.rsi14.toFixed(0) : "—")}
          {row("SMA 50/200", isNum(t.sma50) ? `${price(t.sma50)} / ${price(t.sma200)}` : "—")}
        </dl>
        {t.reasons.length > 0 && <div style={{ marginTop: 8 }} className="faint">Tech {t.signal > 0 ? "+" : ""}{t.signal}: {t.reasons.join(" · ")}</div>}
      </div>
      {a && (
        <div className="hc-section">
          <h5><span className="ai-text">AI research</span><span>{date(a.createdAt)}</span></h5>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginBottom: 6 }}>
            <RatingBadge rating={a.rating} legacy={a.source === "legacy"} />
            <span className="num">FV <b style={{ color: "var(--text-1)" }}>{price(a.fairValue)}</b></span>
            {isNum(a.upside) && <span className={tone(a.upside)}>{pct(a.upside, 1)}</span>}
            {isNum(a.conviction) && <span className="faint">conviction {a.conviction}</span>}
            {item.zone && <span className="pill" style={{ height: 20 }}><span className={`zone-dot ${item.zone}`} /> {ZONE_LABEL[item.zone]}</span>}
          </div>
          {a.positionAction?.action && a.source !== "legacy" && <div style={{ marginBottom: 6 }}><b style={{ color: "var(--text-1)" }}>{ACTION_LABEL[a.positionAction.action] || a.positionAction.action}:</b> {a.positionAction.rationale}</div>}
          <div style={{ display: "-webkit-box", WebkitLineClamp: 5, WebkitBoxOrient: "vertical", overflow: "hidden" }}>{a.summary}</div>
        </div>
      )}
      {(item.alertAbove || item.alertBelow) && <div className="hc-section" style={{ display: "flex", gap: 14 }}><Icon name="bell" size={14} /> {item.alertAbove ? `above ${price(item.alertAbove)}` : ""} {item.alertBelow ? `below ${price(item.alertBelow)}` : ""}</div>}
      {q && <div className="faint" style={{ marginTop: 10, fontSize: "0.8em" }}>Source: {q.source}{phase !== "regular" ? " · regular session closed" : ""}</div>}
      <div className="faint" style={{ marginTop: 4, fontSize: "0.8em" }}>Click the row for charts, transactions and full research.</div>
    </div>
  );
}
