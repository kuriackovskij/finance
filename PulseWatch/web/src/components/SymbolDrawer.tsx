import { researcher } from "./HoldingsTable.tsx";
import { Moves, type Move } from "./Cash.tsx";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, type AnalysisView, type AppState, type Item } from "../api.ts";
import {
  ACTION_LABEL, compactMoney, compactNumber, date, dateTime, isNum, money, pct, plainPct, price, shares, signedMoney, tone, ZONE_LABEL,
} from "../format.ts";
import { Change, Flash, Icon, Logo, RatingBadge, Stat } from "./ui.tsx";
import { PriceChart } from "./charts.tsx";
import { TransactionEditor } from "./TransactionEditor.tsx";
import { FavStar } from "./HoldingsTable.tsx";

type Tab = "overview" | "transactions" | "research" | "settings";

export function SymbolDrawer({ item, state, theme, onClose, onAnalyze, notify }: {
  item: Item; state: AppState; theme: string; onClose: () => void; onAnalyze: (symbols: string[]) => void; notify: (text: string, kind?: "error" | "success") => void;
}) {
  const [tab, setTabRaw] = useState<Tab>("overview");
  const dirtyRef = useRef(false);
  const guard = () => !dirtyRef.current || confirm("Discard unsaved transaction changes?");
  const setTab = (next: Tab) => { if (next === tab || guard()) { dirtyRef.current = false; setTabRaw(next); } };
  const close = () => { if (guard()) onClose(); };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  const q = item.quote; const p = item.position; const a = item.analysis;
  const held = Boolean(p && p.shares > 0);

  return (
    <>
      <div className="scrim" onClick={close} />
      <section className="drawer" aria-label={`${item.symbol} details`}>
        <div className="drawer-head">
          <Logo symbol={item.symbol} src={item.logo} large />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
              <h2 style={{ margin: 0, fontSize: "1.45em" }}>{item.symbol}</h2>
              <FavStar symbol={item.symbol} on={item.pinned} size={18} />
              <span className="pill">{item.exchange || "US"}</span>
              {held ? <span className="pill accent">Holding · {plainPct(p!.weight)}</span> : <span className="pill">Watching</span>}
              <RatingBadge rating={a?.rating} legacy={a?.source === "legacy"} />
            </div>
            <div className="muted" style={{ marginTop: 2 }}>{item.name}{item.sector ? ` · ${item.sector}` : ""}{item.industry ? ` · ${item.industry}` : ""}</div>
          </div>
          <div style={{ textAlign: "right" }}>
            <div className="drawer-price num"><Flash value={q?.price} precision={4}>{price(q?.price)}</Flash></div>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <Change value={q?.change} money /> <Change value={q?.changePct} percent />
            </div>
            {q?.ext && <div className="ext" style={{ justifyContent: "flex-end", display: "flex" }}><span className="tag">{q.ext.session === "pre" ? "PRE" : "POST"}</span> {price(q.ext.price)} <span className={tone(q.ext.change)}>{pct(q.ext.changePct)}</span></div>}
          </div>
          <div style={{ display: "flex", gap: 8, marginLeft: 8 }}>
            <button className="btn ai" onClick={() => onAnalyze([item.symbol])}><Icon name="sparkles" size={15} /> AInalyze</button>
            <button className="btn icon ghost" onClick={close} aria-label="Close"><Icon name="x" /></button>
          </div>
        </div>
        <div style={{ padding: "0 24px" }}>
          <div className="tabs-inline">
            {([["overview", "Overview"], ["transactions", `Transactions${p ? ` · ${p.lots}` : ""}`], ["research", "AI research"], ["settings", "Alerts & notes"]] as Array<[Tab, string]>).map(([key, label]) => (
              <button key={key} className={tab === key ? "active" : ""} onClick={() => setTab(key)}>{label}</button>
            ))}
          </div>
        </div>
        <div className="drawer-body">
          {tab === "overview" && <Overview item={item} theme={theme} />}
          {tab === "transactions" && <div className="card card-pad"><TransactionEditor item={item} notify={notify} onDirtyChange={value => { dirtyRef.current = value; }} /></div>}
          {tab === "research" && <Research item={item} state={state} />}
          {tab === "settings" && <SettingsTab item={item} notify={notify} onDeleted={onClose} />}
        </div>
      </section>
    </>
  );
}

function Overview({ item, theme }: { item: Item; theme: string }) {
  const q = item.quote; const p = item.position; const t = item.technicals; const a = item.analysis;
  const held = Boolean(p && p.shares > 0);
  return (
    <>
      <PriceChart symbol={item.symbol} avgCost={held ? p!.avgCost : null} zones={a?.zones} fairValue={a?.fairValue} alertAbove={item.alertAbove} alertBelow={item.alertBelow} theme={theme} />
      {held && (
        <div className="card card-pad">
          <div className="card-title" style={{ marginBottom: 12 }}>Your position</div>
          <div className="stats">
            <Stat label="Shares" value={shares(p!.shares)} sub={`${p!.lots} transactions`} />
            <Stat label="Avg price" value={price(p!.avgCost)} sub={`first buy ${date(p!.firstBuy)}`} />
            <Stat label="Cost basis" value={money(p!.costBasis)} />
            <Stat label="Market value" value={money(p!.value)} sub={`${plainPct(p!.weight)} of portfolio`} />
            <Stat label="Unrealized" value={signedMoney(p!.unrealized)} className={tone(p!.unrealized)} sub={<span className={tone(p!.unrealizedPct)}>{pct(p!.unrealizedPct)}</span>} />
            <Stat label="Today" value={signedMoney(p!.dayChange)} className={tone(p!.dayChange)} sub={q?.ext ? <>ext. <span className={tone(p!.extChange)}>{signedMoney(p!.extChange)}</span></> : undefined} />
            {p!.realized ? <Stat label="Realized" value={signedMoney(p!.realized)} className={tone(p!.realized)} /> : null}
            {q && q.price < p!.avgCost && <Stat label="Break-even move" value={pct((p!.avgCost / (q?.price || p!.avgCost) - 1) * 100)} sub="to reach avg cost" />}
          </div>
        </div>
      )}
      {a?.zones && q && <ZonesCard item={item} />}
      <div className="card card-pad">
        <div className="card-title" style={{ marginBottom: 12 }}>Market & technicals</div>
        <div className="stats">
          <Stat label="Prev close" value={price(q?.prevClose)} sub={q?.open ? `open ${price(q.open)}` : undefined} />
          <Stat label="Day range" value={q?.low ? `${price(q.low)}–${price(q.high)}` : "—"} />
          <Stat label="52-week" value={isNum(t.low52) ? `${price(t.low52)}–${price(t.high52)}` : "—"} sub={isNum(t.high52) && q ? `${pct((q.price / t.high52 - 1) * 100, 1)} from high` : undefined} />
          <Stat label="Volume" value={compactNumber(q?.volume)} />
          <Stat label="Market cap" value={compactMoney(item.marketCap)} />
          <Stat label="Next earnings" value={item.nextEarnings ? date(item.nextEarnings) : "—"} />
          <Stat label="RSI (14)" value={isNum(t.rsi14) ? t.rsi14.toFixed(0) : "—"} sub={isNum(t.rsi14) ? (t.rsi14 >= 70 ? "overbought" : t.rsi14 <= 30 ? "oversold" : "neutral") : undefined} />
          <Stat label="SMA 20 / 50" value={isNum(t.sma50) ? `${price(t.sma20)} / ${price(t.sma50)}` : "—"} />
          <Stat label="SMA 200" value={price(t.sma200)} sub={isNum(t.sma200) && q ? `${pct((q.price / t.sma200 - 1) * 100, 1)} vs price` : undefined} />
          <Stat label="Volatility 30d" value={isNum(t.volatility30) ? `${t.volatility30.toFixed(0)}%` : "—"} sub="annualised" />
          {(["1W", "1M", "3M", "6M", "YTD", "1Y"] as const).map(key => <Stat key={key} label={`Perf ${key}`} value={pct(t.perf[key], 1)} className={tone(t.perf[key])} />)}
        </div>
        {t.reasons.length > 0 && <div className="notice" style={{ marginTop: 12 }}><b>Technical score {t.signal > 0 ? "+" : ""}{t.signal}</b> — {t.reasons.join(" · ")}</div>}
        {q && <div className="faint" style={{ marginTop: 8, fontSize: "0.84em" }}>Quote source: {q.source} · bid/ask {q.bid ? `${price(q.bid)} / ${price(q.ask)}` : "n/a"}</div>}
      </div>
    </>
  );
}

function ZonesCard({ item }: { item: Item }) {
  const a = item.analysis!; const z = a.zones!; const q = item.quote!;
  const current = q.ext?.price ?? q.price;
  const segments = [
    { key: "strong_buy", label: "Strong buy", zone: z.strongBuy, bg: "color-mix(in srgb, var(--up) 55%, transparent)" },
    { key: "buy", label: "Buy", zone: z.buy, bg: "color-mix(in srgb, var(--up) 28%, transparent)" },
    { key: "hold", label: "Hold", zone: z.hold, bg: "var(--surface-3)" },
    { key: "profit_take", label: "Take profit", zone: z.profitTake, bg: "color-mix(in srgb, var(--warn) 35%, transparent)" },
    { key: "sell", label: "Sell", zone: z.sellReduce, bg: "color-mix(in srgb, var(--down) 50%, transparent)" },
  ].filter(segment => segment.zone);
  if (!segments.length) return null;
  const min = Math.min(segments[0].zone!.low, current * 0.97); const max = Math.max(segments.at(-1)!.zone!.high, current * 1.03);
  const pos = (value: number) => ((value - min) / (max - min)) * 100;
  return (
    <div className="card card-pad">
      <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 12 }}>
        <div className="card-title">Researched price zones</div>
        <span className="faint">{a.source === "legacy" ? "PulseWatch v1 research" : `AInalyze${researcher(a) ? ` by ${researcher(a)}` : ""}`} · {date(a.createdAt)}</span>
      </div>
      <div className="zones-bar">
        <div style={{ width: `${pos(segments[0].zone!.low)}%`, background: "transparent" }} />
        {segments.map(segment => (
          <div key={segment.key} style={{ width: `${pos(segment.zone!.high) - pos(segment.zone!.low)}%`, background: segment.bg }} title={`${segment.label}: ${price(segment.zone!.low)} – ${price(segment.zone!.high)}`}>{segment.label}</div>
        ))}
        <span className="marker" style={{ left: `${pos(current)}%` }} title={`Now ${price(current)}`} />
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", marginTop: 10, fontSize: "0.88em" }} className="muted num">
        <span>Ideal buy <b style={{ color: "var(--text-1)" }}>{price(a.idealBuy)}</b></span>
        <span>Fair value <b className="ai-text">{price(a.fairValue)}</b></span>
        <span>Ideal sell <b style={{ color: "var(--text-1)" }}>{price(a.idealSell)}</b></span>
        <span>Now <b style={{ color: "var(--text-1)" }}>{price(current)}</b> {item.zone ? `· ${ZONE_LABEL[item.zone]}` : ""}</span>
      </div>
    </div>
  );
}

// ───────────────────────────── research ─────────────────────────────

type SymbolPayload = {
  asOf?: string; rating?: string; conviction?: number | null; horizon?: string; fairValue?: number; summary?: string; thesis?: string;
  analystConsensus?: { mean: number | null; low: number | null; high: number | null; analysts: number | null; source: string | null; date: string | null };
  bullCase?: string[]; bearCase?: string[]; risks?: string[]; catalysts?: Array<{ event: string; date: string | null }>;
  positionAction?: { action: string; rationale: string; amountUsd?: number | null; shares?: number | null; moves?: Move[] }; earnings?: { nextDate: string | null; lastQuarter: string | null };
  sources?: Array<{ title: string; url: string; date: string | null }>; zonesDerived?: boolean;
};

function Research({ item }: { item: Item; state: AppState }) {
  const [history, setHistory] = useState<AnalysisView[] | null>(null);
  const [index, setIndex] = useState(0);
  useEffect(() => { api<AnalysisView[]>(`/api/analyses/${encodeURIComponent(item.symbol)}`).then(rows => { setHistory(rows); setIndex(0); }).catch(() => setHistory([])); }, [item.symbol, item.analysis?.id]);
  if (!history) return <div className="skeleton" style={{ height: 200 }} />;
  if (!history.length) return <div className="card empty"><h3>No research yet</h3><div>Click <b>AInalyze</b> above — your AI agent will pick it up on its next check.</div></div>;
  const current = history[index];
  const payload = current.payload as SymbolPayload;
  const list = (title: string, items?: string[], cls = "") => items && items.length ? <div><div className="card-title" style={{ marginBottom: 8 }}>{title}</div><ul className={`bullets ${cls}`}>{items.map((entry, i) => <li key={i}>{entry}</li>)}</ul></div> : null;
  const priceThen = current.priceAt;
  const block = (children: ReactNode) => <div className="card card-pad" style={{ display: "grid", gap: 14 }}>{children}</div>;
  return (
    <>
      {block(<>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            <RatingBadge rating={current.rating} legacy={current.source === "legacy"} />
            <span className="num" style={{ fontSize: "1.2em", fontWeight: 700 }}>FV {price(current.fairValue)}</span>
            {item.quote && current.fairValue && <span className={tone(current.fairValue - item.quote.price)}>{pct((current.fairValue / item.quote.price - 1) * 100, 1)} vs. now</span>}
            {isNum(current.conviction) && <span className="pill ai">conviction {current.conviction}</span>}
            {payload.horizon && <span className="faint">{payload.horizon}</span>}
          </div>
          <span className="faint">{dateTime(current.createdAt)} · {researcher(current) || current.source}{priceThen ? ` · price then ${price(priceThen)}` : ""}</span>
        </div>
        {payload.positionAction?.action && current.source !== "legacy" && (
          <div className="notice ai">
            <b>{ACTION_LABEL[payload.positionAction.action] || payload.positionAction.action}</b>
            {payload.positionAction.amountUsd ? <b className="num"> {money(payload.positionAction.amountUsd, 0)}{payload.positionAction.shares ? ` (≈ ${+Number(payload.positionAction.shares).toFixed(2)} sh)` : ""}</b> : null} — {payload.positionAction.rationale}
            <Moves moves={payload.positionAction.moves} />
          </div>
        )}
        <div className="prose"><p>{current.summary}</p>{payload.thesis && payload.thesis.split(/\n+/).map((paragraph, i) => <p key={i} className="muted">{paragraph}</p>)}</div>
        <div className="grid2">{list("Bull case", payload.bullCase)}{list("Bear case", payload.bearCase)}</div>
        <div className="grid2">
          {payload.catalysts && payload.catalysts.length > 0 && <div><div className="card-title" style={{ marginBottom: 8 }}>Catalysts</div><ul className="bullets">{payload.catalysts.map((c, i) => <li key={i}>{c.date && <b>{c.date}: </b>}{c.event}</li>)}</ul></div>}
          {list("Risks", payload.risks)}
        </div>
        {payload.analystConsensus && (payload.analystConsensus.mean || payload.analystConsensus.high) && (
          <div className="stats">
            <Stat label="Consensus mean" value={price(payload.analystConsensus.mean)} sub={payload.analystConsensus.analysts ? `${payload.analystConsensus.analysts} analysts` : undefined} />
            <Stat label="Target low" value={price(payload.analystConsensus.low)} />
            <Stat label="Target high" value={price(payload.analystConsensus.high)} />
            <Stat label="Consensus source" value={<span style={{ fontSize: "0.7em" }}>{payload.analystConsensus.source || "—"}</span>} sub={payload.analystConsensus.date || undefined} />
          </div>
        )}
        {payload.earnings?.lastQuarter && <div className="notice"><b>Last quarter:</b> {payload.earnings.lastQuarter}{payload.earnings.nextDate ? ` · next report ${payload.earnings.nextDate}` : ""}</div>}
        {payload.sources && payload.sources.length > 0 && (
          <div><div className="card-title" style={{ marginBottom: 8 }}>Sources</div>
            <ul className="bullets">{payload.sources.map((source, i) => <li key={i}><a href={source.url} target="_blank" rel="noreferrer">{source.title}</a>{source.date ? <span className="faint"> · {source.date}</span> : null}</li>)}</ul>
          </div>
        )}
        {payload.zonesDerived && <div className="faint" style={{ fontSize: "0.84em" }}>Zones were derived mechanically (70–130% of fair value) because the agent did not supply them.</div>}
      </>)}
      {history.length > 1 && block(<>
        <div className="card-title">Research history · {history.length}</div>
        <div className="timeline">
          {history.map((entry, i) => (
            <div key={entry.id} className="tl" onClick={() => setIndex(i)} style={i === index ? { background: "var(--accent-soft)" } : undefined}>
              <span className="faint num">{date(entry.createdAt)}</span>
              <span style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <RatingBadge rating={entry.rating} legacy={entry.source === "legacy"} />
                <b className="num">FV {price(entry.fairValue)}</b>
                {entry.priceAt ? <span className="faint num">at {price(entry.priceAt)}</span> : null}
                <span className="muted" style={{ flex: 1, minWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{entry.summary}</span>
              </span>
            </div>
          ))}
        </div>
      </>)}
    </>
  );
}

// ───────────────────────────── settings tab ─────────────────────────────

function SettingsTab({ item, notify, onDeleted }: { item: Item; notify: (text: string, kind?: "error" | "success") => void; onDeleted: () => void }) {
  const [above, setAbove] = useState(item.alertAbove?.toString() || "");
  const [below, setBelow] = useState(item.alertBelow?.toString() || "");
  const [notes, setNotes] = useState(item.notes || "");
  const save = async (body: Record<string, unknown>, message = "Saved") => {
    try { await api(`/api/symbols/${encodeURIComponent(item.symbol)}`, { method: "PATCH", json: body }); notify(message, "success"); }
    catch (err) { notify((err as Error).message, "error"); }
  };
  const remove = async () => {
    const lots = item.position?.lots || 0;
    if (!confirm(lots ? `Remove ${item.symbol} AND its ${lots} transactions? Research history and price history are kept.` : `Stop watching ${item.symbol}?`)) return;
    try { await api(`/api/symbols/${encodeURIComponent(item.symbol)}?force=1`, { method: "DELETE" }); notify(`${item.symbol} removed`, "success"); onDeleted(); }
    catch (err) { notify((err as Error).message, "error"); }
  };
  return (
    <div className="grid2">
      <div className="card card-pad" style={{ display: "grid", gap: 14, alignContent: "start" }}>
        <div className="card-title"><Icon name="bell" size={15} /> Price alerts</div>
        <div className="muted" style={{ fontSize: "0.9em" }}>Alerts fire once when the price (incl. extended hours) crosses the level. You get an in-app toast and a desktop notification if allowed.</div>
        <div className="grid2" style={{ gap: 10 }}>
          <label className="field">Notify above<input className="input" type="number" step="any" value={above} placeholder={item.quote ? price(item.quote.price * 1.1) : ""} onChange={event => setAbove(event.target.value)} /></label>
          <label className="field">Notify below<input className="input" type="number" step="any" value={below} placeholder={item.quote ? price(item.quote.price * 0.9) : ""} onChange={event => setBelow(event.target.value)} /></label>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn primary" onClick={() => save({ alertAbove: above || null, alertBelow: below || null }, "Alerts saved")}>Save alerts</button>
          {item.analysis?.zones?.buy && <button className="btn" onClick={() => { setBelow(String(item.analysis!.zones!.buy!.high)); setAbove(String(item.analysis!.zones!.profitTake?.low || "")); }}>Use AI buy / profit zones</button>}
        </div>
      </div>
      <div className="card card-pad" style={{ display: "grid", gap: 14, alignContent: "start" }}>
        <div className="card-title">Notes</div>
        <textarea className="input" rows={6} value={notes} onChange={event => setNotes(event.target.value)} placeholder="Why you own it, what would make you sell…" />
        <div style={{ display: "flex", gap: 8, justifyContent: "space-between" }}>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn primary" onClick={() => save({ notes })}>Save notes</button>
            <button className="btn" onClick={() => save({ pinned: !item.pinned }, item.pinned ? "Removed from favourites" : "Added to favourites")}><Icon name="star" size={14} className={item.pinned ? "fav-on" : ""} /> {item.pinned ? "Remove from favourites" : "Add to favourites"}</button>
          </div>
          <button className="btn danger" onClick={remove}><Icon name="trash" size={14} /> Remove</button>
        </div>
      </div>
    </div>
  );
}
