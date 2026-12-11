import { researcher } from "./HoldingsTable.tsx";
import { Moves, type Move } from "./Cash.tsx";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, usePersistentState, type AnalysisView, type AppState, type Item, type JobView } from "../api.ts";
import { ACTION_LABEL, ago, date, dateTime, isNum, money, pct, plainPct, price, signedMoney, tone, ZONE_LABEL } from "../format.ts";
import { Icon, InfoTip, Logo, RatingBadge, Seg, Stat } from "./ui.tsx";
import { PortfolioChart, PORTFOLIO_RANGES, usePortfolioHistory, type PortfolioRange } from "./charts.tsx";

// ───────────────────────────── treemap ─────────────────────────────

type Rect = { x: number; y: number; w: number; h: number };

function squarify<T>(items: Array<{ value: number; data: T }>, rect: Rect): Array<Rect & { data: T }> {
  const out: Array<Rect & { data: T }> = [];
  const total = items.reduce((sum, item) => sum + item.value, 0);
  if (!total) return out;
  const scale = (rect.w * rect.h) / total;
  let queue = items.map(item => ({ ...item, area: item.value * scale }));
  let { x, y, w, h } = rect;
  const worst = (row: typeof queue, side: number) => {
    const sum = row.reduce((s, r) => s + r.area, 0);
    const max = Math.max(...row.map(r => r.area)); const min = Math.min(...row.map(r => r.area));
    return Math.max((side * side * max) / (sum * sum), (sum * sum) / (side * side * min));
  };
  while (queue.length) {
    const side = Math.min(w, h);
    let row = [queue[0]]; let i = 1;
    while (i < queue.length && worst([...row, queue[i]], side) <= worst(row, side)) { row = [...row, queue[i]]; i += 1; }
    const sum = row.reduce((s, r) => s + r.area, 0);
    if (w >= h) {
      const colW = sum / h; let cy = y;
      for (const r of row) { const rh = r.area / colW; out.push({ x, y: cy, w: colW, h: rh, data: r.data }); cy += rh; }
      x += colW; w -= colW;
    } else {
      const rowH = sum / w; let cx = x;
      for (const r of row) { const rw = r.area / rowH; out.push({ x: cx, y, w: rw, h: rowH, data: r.data }); cx += rw; }
      y += rowH; h -= rowH;
    }
    queue = queue.slice(i);
  }
  return out;
}

function divergingColor(value: number, span: number) {
  const t = Math.max(-1, Math.min(1, value / span));
  const base = t >= 0 ? "11, 150, 60" : "214, 52, 54";
  const neutral = "70, 76, 90";
  if (Math.abs(t) < 0.04) return `rgb(${neutral})`;
  const [r1, g1, b1] = neutral.split(",").map(Number); const [r2, g2, b2] = base.split(",").map(Number);
  const k = 0.25 + 0.75 * Math.abs(t);
  return `rgb(${Math.round(r1 + (r2 - r1) * k)}, ${Math.round(g1 + (g2 - g1) * k)}, ${Math.round(b1 + (b2 - b1) * k)})`;
}

function Treemap({ items, metric, onOpen }: { items: Item[]; metric: "day" | "total"; onOpen: (symbol: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 900, h: 420 });
  const [hover, setHover] = useState<Item | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    const observer = new ResizeObserver(entries => setSize({ w: entries[0].contentRect.width, h: entries[0].contentRect.height }));
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  const held = items.filter(item => item.position && item.position.shares > 0 && (item.position.value || 0) > 0).sort((a, b) => b.position!.value! - a.position!.value!);
  const cells = squarify(held.map(item => ({ value: item.position!.value!, data: item })), { x: 0, y: 0, w: size.w, h: size.h });
  const valueOf = (item: Item) => (metric === "day" ? item.quote?.changePct ?? 0 : item.position?.unrealizedPct ?? 0);
  const span = metric === "day" ? 3 : 30;
  return (
    <div className="treemap" ref={ref}>
      {cells.map(cell => {
        const item = cell.data; const v = valueOf(item);
        const big = cell.w > 70 && cell.h > 46;
        return (
          <div key={item.symbol} className="cell" style={{ left: cell.x, top: cell.y, width: cell.w, height: cell.h, background: divergingColor(v, span) }}
            onClick={() => onOpen(item.symbol)} onMouseEnter={() => setHover(item)} onMouseLeave={() => setHover(null)}
            title={`${item.symbol} · ${money(item.position!.value, 0)} · ${pct(v)}`}>
            {big ? <><b>{item.symbol}</b><span>{pct(v)}<br />{plainPct(item.position!.weight)}</span></> : cell.w > 34 && cell.h > 20 ? <b style={{ fontSize: "0.75em" }}>{item.symbol}</b> : null}
          </div>
        );
      })}
      {hover && (
        <div className="chart-tip" style={{ right: 10, bottom: 10 }}>
          <b>{hover.symbol} · {hover.name}</b>
          <div className="row"><span className="muted">Value</span><span className="num">{money(hover.position!.value, 0)} ({plainPct(hover.position!.weight)})</span></div>
          <div className="row"><span className="muted">Today</span><span className={`num ${tone(hover.quote?.changePct)}`}>{pct(hover.quote?.changePct)} · {signedMoney(hover.position!.dayChange, 0)}</span></div>
          <div className="row"><span className="muted">Unrealized</span><span className={`num ${tone(hover.position!.unrealized)}`}>{pct(hover.position!.unrealizedPct)} · {signedMoney(hover.position!.unrealized, 0)}</span></div>
        </div>
      )}
    </div>
  );
}

// ───────────────────────────── analytics view ─────────────────────────────

export function AnalyticsView({ state, theme, onOpen }: { state: AppState; theme: string; onOpen: (symbol: string) => void }) {
  const [range, setRange] = usePersistentState<PortfolioRange>("pw.analyticsRange", "ALL");
  const [mode, setMode] = usePersistentState<"value" | "pnl">("pw.analyticsMode", "value");
  const [heat, setHeat] = usePersistentState<"day" | "total">("pw.heat", "day");
  const history = usePortfolioHistory(range, Math.floor(state.generatedAt / 300_000));
  const held = state.items.filter(item => item.position && item.position.shares > 0);
  const s = state.summary;

  const concentration = useMemo(() => {
    const weights = held.map(item => (item.position!.weight || 0) / 100).sort((a, b) => b - a);
    const hhi = weights.reduce((sum, w) => sum + w * w, 0);
    return { top5: weights.slice(0, 5).reduce((sum, w) => sum + w, 0) * 100, effective: hhi ? 1 / hhi : 0, largest: [...held].sort((a, b) => b.position!.weight - a.position!.weight)[0] };
  }, [held]);

  const sectors = useMemo(() => {
    const map = new Map<string, { value: number; pnl: number; count: number }>();
    for (const item of held) {
      const key = item.sector || "Unclassified";
      const entry = map.get(key) || { value: 0, pnl: 0, count: 0 };
      entry.value += item.position!.value || 0; entry.pnl += item.position!.unrealized || 0; entry.count += 1;
      map.set(key, entry);
    }
    return [...map.entries()].sort((a, b) => b[1].value - a[1].value);
  }, [held]);

  const contributors = useMemo(() => [...held].filter(item => isNum(item.position!.unrealized)).sort((a, b) => b.position!.unrealized! - a.position!.unrealized!), [held]);
  const maxAbs = Math.max(1, ...contributors.map(item => Math.abs(item.position!.unrealized!)));
  const upside = useMemo(() => state.items.filter(item => isNum(item.analysis?.upside)).sort((a, b) => b.analysis!.upside! - a.analysis!.upside!), [state.items]);
  const maxUp = Math.max(1, ...upside.map(item => Math.abs(item.analysis!.upside!)));
  const stats = history?.stats;
  const first = history?.points?.[0]; const last = history?.points?.at(-1);

  return (
    <div className="stack">
      <div className="card">
        <div className="card-head">
          <div className="card-title"><Icon name="chart" size={15} /> Portfolio history <InfoTip title="Portfolio history" text={<><b>Value vs. cost</b>: what your holdings were worth each day (shares held that day × closing price) against your cost basis that day. The gap is unrealized P/L.{"\n\n"}<b>Return %</b>: unrealized return on cost each day. It isn't affected by how much money you added, so periods are comparable.{"\n\n"}Rebuilt from your transactions and daily closes. 1D uses intraday snapshots taken every 5 minutes.</>} /></div>
          <div style={{ display: "flex", gap: 12, alignItems: "center" }}>
            {mode === "value" && <div className="chart-legend"><span><i style={{ background: "var(--accent)" }} />Market value</span><span><i style={{ background: "var(--text-3)" }} />Cost basis</span></div>}
            <Seg value={mode} options={[["value", "Value vs. cost"], ["pnl", "Return %"]]} onChange={setMode} />
            <Seg value={range} options={[...PORTFOLIO_RANGES]} onChange={setRange} />
          </div>
        </div>
        <div style={{ padding: "0 12px 12px" }}><PortfolioChart data={history} theme={theme} mode={mode} height="chart-box tall" /></div>
        <div style={{ padding: "0 20px 18px" }} className="stats">
          <Stat label="Market value" value={money(s.marketValue, 0)} sub={`cost ${money(s.costBasis, 0)} · cash ${money(s.cash, 0)}`} tip="Current value of all holdings at the latest prices. “cost” is your cost basis: what you paid for the shares you still hold. “cash” is the cash in the brokerage account (not included in this figure; the portfolio value on the dashboard includes it)." />
          <Stat label="Unrealized" value={signedMoney(s.unrealized, 0)} className={tone(s.unrealized)} sub={pct(s.unrealizedPct)} tip="Market value minus cost basis: your paper gain or loss now, in $ and as a return on cost." />
          {first && last && !history?.intraday && <Stat label={`P/L change · ${range}`} value={signedMoney((last.pnl ?? 0) - (first.pnl ?? 0), 0)} className={tone((last.pnl ?? 0) - (first.pnl ?? 0))} sub="market moves only, excl. new buys" tip="How much your unrealized P/L changed over the selected range. Money you added through new buys is excluded; only price moves count." />}
          {stats && <Stat label="Max drawdown" value={`${stats.maxDrawdownPts.toFixed(1)} pts`} className="down" sub={`${date(stats.drawdownFrom)} → ${date(stats.drawdownTo)}`} tip={<>The largest peak-to-trough fall of your return % in the range, in percentage points. Example: from +12% to −3% is −15 pts.{"\n\n"}Measured on return (not $ value), so new buys don't hide or exaggerate it. The dates show when the peak and the low happened.</>} />}
          {stats && <Stat label="Best day" value={signedMoney(stats.bestDay.change, 0)} className="up" sub={date(stats.bestDay.date)} tip="The trading day in the range on which your holdings gained the most in $ (price moves only, at that day's share count)." />}
          {stats && <Stat label="Worst day" value={signedMoney(stats.worstDay.change, 0)} className="down" sub={date(stats.worstDay.date)} tip="The trading day in the range on which your holdings lost the most in $ (price moves only)." />}
          {stats && <Stat label="Up / down days" value={`${stats.upDays} / ${stats.downDays}`} sub={`${plainPct((stats.upDays / Math.max(1, stats.upDays + stats.downDays)) * 100, 0)} positive`} tip="Number of trading days in the range on which the portfolio closed up vs. down (unchanged days count as down), and the share of positive days." />}
          <Stat label="Top-5 weight" value={plainPct(concentration.top5)} sub={concentration.largest ? `largest ${concentration.largest.symbol} ${plainPct(concentration.largest.position!.weight)}` : undefined} tip="Share of your portfolio value held in your 5 largest positions. Above roughly 60% means the results depend heavily on a few names." />
          <Stat label="Effective holdings" value={concentration.effective.toFixed(1)} sub={`of ${held.length} (1 / HHI)`} tip={<>How many equally sized positions your portfolio behaves like. It is 1 ÷ the Herfindahl index (sum of squared weights).{"\n\n"}Example: 25 holdings with an effective number of 5 means a few big positions dominate. Equal weights would give 25.</>} />
        </div>
      </div>

      <div className="grid2">
        <div className="card">
          <div className="card-head">
            <div className="card-title">Heatmap · size = position value <InfoTip title="Heatmap" text={<>Each tile is a holding; its <b>area</b> is proportional to the position's value.{"\n\n"}<b>Colour</b>: green up, red down. Shows today's % change, or the unrealized % since purchase (toggle on the right). Colours top out at ±3% (today) or ±30% (unrealized). Click a tile to open the symbol.</>} /></div>
            <Seg value={heat} options={[["day", "Today %"], ["total", "Unrealized %"]]} onChange={setHeat} />
          </div>
          <div style={{ padding: "0 14px 14px" }}>
            <Treemap items={state.items} metric={heat} onOpen={onOpen} />
            <div className="chart-legend" style={{ marginTop: 8 }}><span><i style={{ background: divergingColor(-1, 1) }} />{heat === "day" ? "≤ −3%" : "≤ −30%"}</span><span><i style={{ background: divergingColor(0, 1) }} />0%</span><span><i style={{ background: divergingColor(1, 1) }} />{heat === "day" ? "≥ +3%" : "≥ +30%"}</span></div>
          </div>
        </div>
        <div className="card">
          <div className="card-head"><div className="card-title">Contribution to unrealized P/L <InfoTip title="Contribution to unrealized P/L" text="Each holding's unrealized gain (green, right) or loss (red, left) in $, largest first. Together they add up to the total on the right. Shows which positions drive your result." /></div><span className="card-sub">{signedMoney(s.unrealized, 0)} total</span></div>
          <div style={{ padding: "0 20px 16px", maxHeight: 470, overflow: "auto" }}>
            {contributors.map(item => {
              const v = item.position!.unrealized!;
              return (
                <div key={item.symbol} className="alloc-row" style={{ gridTemplateColumns: "62px 1fr 1fr 90px" }} onClick={() => onOpen(item.symbol)}>
                  <b>{item.symbol}</b>
                  <span style={{ display: "flex", justifyContent: "flex-end" }}>{v < 0 && <span className="alloc-bar" style={{ width: `${(Math.abs(v) / maxAbs) * 100}%`, background: "var(--down)", height: 10 }} />}</span>
                  <span>{v > 0 && <span className="alloc-bar" style={{ width: `${(v / maxAbs) * 100}%`, background: "var(--up)", height: 10, display: "block" }} />}</span>
                  <span className={`num ${tone(v)}`} style={{ textAlign: "right" }}>{signedMoney(v, 0)}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      <div className="grid2">
        <div className="card">
          <div className="card-head"><div className="card-title">Sector allocation <InfoTip title="Sector allocation" text={<>Your holdings grouped by sector: number of positions, share of portfolio value (bar = relative to the largest sector), $ value and unrealized P/L.{"\n\n"}Sectors come from the TradingView data feed. Symbols without sector data are listed as Unclassified.</>} /></div><span className="card-sub">sector data from TradingView / AI research</span></div>
          <div style={{ padding: "0 20px 16px" }}>
            <table className="mini-table">
              <thead><tr><th>Sector</th><th className="r">Positions</th><th>Weight</th><th className="r">Value</th><th className="r">Unrealized</th></tr></thead>
              <tbody>
                {sectors.map(([name, entry]) => (
                  <tr key={name}>
                    <td>{name}</td>
                    <td className="r">{entry.count}</td>
                    <td style={{ width: "34%" }}><div style={{ display: "flex", gap: 8, alignItems: "center" }}><span className="alloc-bar" style={{ flex: 1 }}><span style={{ width: `${(entry.value / (sectors[0][1].value || 1)) * 100}%` }} /></span><span className="num" style={{ width: 48, textAlign: "right" }}>{plainPct((entry.value / (s.marketValue || 1)) * 100)}</span></div></td>
                    <td className="r">{money(entry.value, 0)}</td>
                    <td className={`r ${tone(entry.pnl)}`}>{signedMoney(entry.pnl, 0)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="card">
          <div className="card-head"><div className="card-title" style={{ color: "var(--ai)" }}><Icon name="sparkles" size={15} /> Upside to AI fair value <InfoTip title="Upside to AI fair value" text={<>For every symbol with AInalyze research: how far the fair value estimated by your AI agent is above (green) or below (red) the current price, plus its rating.{"\n\n"}Fair values only update when you run AInalyze. Older research is less reliable. Not financial advice.</>} /></div><span className="card-sub">{upside.length} researched symbols</span></div>
          <div style={{ padding: "0 20px 16px", maxHeight: 470, overflow: "auto" }}>
            {upside.length === 0 && <div className="faint">Run AInalyze to populate fair values.</div>}
            {upside.map(item => {
              const v = item.analysis!.upside!;
              return (
                <div key={item.symbol} className="alloc-row" style={{ gridTemplateColumns: "62px 1fr 1fr 70px 96px" }} onClick={() => onOpen(item.symbol)}>
                  <b>{item.symbol}</b>
                  <span style={{ display: "flex", justifyContent: "flex-end" }}>{v < 0 && <span className="alloc-bar" style={{ width: `${(Math.abs(v) / maxUp) * 100}%`, background: "var(--down)", height: 10 }} />}</span>
                  <span>{v > 0 && <span className="alloc-bar" style={{ width: `${(v / maxUp) * 100}%`, background: "var(--up)", height: 10, display: "block" }} />}</span>
                  <span className={`num ${tone(v)}`} style={{ textAlign: "right" }}>{pct(v, 0)}</span>
                  <span style={{ textAlign: "right" }}><RatingBadge rating={item.analysis!.rating} legacy={item.analysis!.source === "legacy"} /></span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────── AI view ─────────────────────────────

type PortfolioPayload = {
  healthScore?: number | null; riskLevel?: string; summary?: string; diversification?: string; concentrationWarnings?: string[]; themes?: string[];
  actions?: Array<{ symbol: string; action: string; priority: string; rationale: string; amountUsd?: number | null; moves?: Move[] }>; cashPlan?: string; risks?: string[]; opportunities?: string[];
};

export function AiView({ state, jobs, agentLastSeen, agentName, onOpen, onAnalyze, onCancelJob }: {
  state: AppState; jobs: JobView[]; agentLastSeen: number | null; agentName: string | null; onOpen: (symbol: string) => void; onAnalyze: (symbols?: string[]) => void; onCancelJob: (id: number) => void;
}) {
  const [reviews, setReviews] = useState<AnalysisView[]>([]);
  const [index, setIndex] = useState(0);
  useEffect(() => { api<AnalysisView[]>("/api/analyses/portfolio").then(rows => { setReviews(rows); setIndex(0); }).catch(() => undefined); }, [state.portfolioAnalysis?.id]);
  const review = reviews[index];
  const payload = (review?.payload || {}) as PortfolioPayload;
  const board = [...state.items].sort((a, b) => (b.analysis?.upside ?? -999) - (a.analysis?.upside ?? -999));
  const stale = state.items.filter(item => !item.analysis || Date.now() - item.analysis.createdAt > 30 * 86400_000).map(item => item.symbol);

  return (
    <div className="dash-grid">
      <div className="stack">
        <div className="card ai-panel card-pad" style={{ display: "grid", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div className="card-title" style={{ color: "var(--ai)" }}><Icon name="brain" size={16} /> Portfolio review <InfoTip title="Portfolio review" text="Written by your AI agent at the end of an “AInalyze all” run, using the fresh per-symbol research: health score (0–100), risk level, concentration warnings, prioritised actions, themes, risks and opportunities. Educational, not financial advice." /></div>
            {reviews.length > 0 && (
              <select className="input" style={{ width: 260, height: 32 }} value={index} onChange={event => setIndex(Number(event.target.value))}>
                {reviews.map((entry, i) => <option key={entry.id} value={i}>{dateTime(entry.createdAt)} · {researcher(entry) || "agent"}</option>)}
              </select>
            )}
          </div>
          {!review && <div className="empty"><h3>No portfolio review yet</h3><div>“AInalyze all” asks your agent for a per-symbol analysis plus a whole-portfolio review.</div><button className="btn ai" onClick={() => onAnalyze()}><Icon name="sparkles" size={15} /> AInalyze all</button></div>}
          {review && (
            <>
              <div className="stats">
                <Stat label="Health score" value={isNum(payload.healthScore) ? `${payload.healthScore}/100` : "—"} />
                <Stat label="Risk level" value={<span style={{ textTransform: "capitalize" }}>{payload.riskLevel || "—"}</span>} className={payload.riskLevel === "high" ? "down" : payload.riskLevel === "elevated" ? "" : "up"} />
                <Stat label="Generated" value={date(review.createdAt)} sub={ago(review.createdAt)} />
              </div>
              <div className="prose"><p>{payload.summary}</p>{payload.diversification && <p className="muted">{payload.diversification}</p>}</div>
              {payload.concentrationWarnings && payload.concentrationWarnings.length > 0 && <div className="notice warn">{payload.concentrationWarnings.map((warning, i) => <div key={i}>⚠ {warning}</div>)}</div>}
              {payload.cashPlan && <div className="notice ai"><b><Icon name="wallet" size={14} /> Cash plan</b> · {payload.cashPlan}</div>}
              {payload.actions && payload.actions.length > 0 && (
                <table className="mini-table">
                  <thead><tr><th>Priority</th><th>Symbol</th><th>Action</th><th>Why</th></tr></thead>
                  <tbody>{payload.actions.map((action, i) => (
                    <tr key={i} onClick={() => onOpen(action.symbol)} style={{ cursor: "pointer" }}>
                      <td><span className={`pill ${action.priority === "high" ? "down" : action.priority === "medium" ? "warn" : ""}`} style={{ height: 20 }}>{action.priority}</span></td>
                      <td><b>{action.symbol}</b></td>
                      <td className="nowrap">{ACTION_LABEL[action.action] || action.action}{action.amountUsd ? <div className="num faint">{money(action.amountUsd, 0)}</div> : null}</td>
                      <td className="muted" style={{ whiteSpace: "normal" }}>{action.rationale}<Moves moves={action.moves} onOpen={onOpen} /></td>
                    </tr>
                  ))}</tbody>
                </table>
              )}
              <div className="grid3">
                {payload.themes && payload.themes.length > 0 && <div><div className="card-title" style={{ marginBottom: 8 }}>Themes</div><ul className="bullets">{payload.themes.map((entry, i) => <li key={i}>{entry}</li>)}</ul></div>}
                {payload.risks && payload.risks.length > 0 && <div><div className="card-title" style={{ marginBottom: 8 }}>Risks</div><ul className="bullets">{payload.risks.map((entry, i) => <li key={i}>{entry}</li>)}</ul></div>}
                {payload.opportunities && payload.opportunities.length > 0 && <div><div className="card-title" style={{ marginBottom: 8 }}>Opportunities</div><ul className="bullets">{payload.opportunities.map((entry, i) => <li key={i}>{entry}</li>)}</ul></div>}
              </div>
            </>
          )}
        </div>

        <div className="card">
          <div className="card-head"><div className="card-title">Research board <InfoTip title="Research board" text="Latest AI research per symbol: price vs. the AI fair value, upside, rating, which buy/hold/sell zone the price is in now, the suggested action for your position, the agent's conviction (0–100) and how old the research is. Click a row for the full report." /></div><span className="card-sub">sorted by upside to fair value · click a row for the full report</span></div>
          <div className="table-wrap">
            <table className="grid">
              <thead><tr><th className="left">Symbol</th><th>Price</th><th>Fair value</th><th>Upside</th><th className="left">Rating</th><th className="left">Zone</th><th className="left">Action</th><th>Conviction</th><th>Researched</th></tr></thead>
              <tbody>
                {board.map(item => {
                  const a = item.analysis;
                  return (
                    <tr key={item.symbol} onClick={() => onOpen(item.symbol)}>
                      <td className="left"><div className="sym" style={{ minWidth: 160 }}><Logo symbol={item.symbol} src={item.logo} /><div className="sym-text"><span className="sym-ticker">{item.symbol}</span><span className="sym-name">{item.position && item.position.shares > 0 ? `holding · ${plainPct(item.position.weight)}` : "watching"}</span></div></div></td>
                      <td>{price(item.quote?.price)}</td>
                      <td className="ai-text" style={{ fontWeight: 650 }}>{price(a?.fairValue)}</td>
                      <td className={tone(a?.upside)}>{pct(a?.upside, 1)}</td>
                      <td className="left"><RatingBadge rating={a?.rating} legacy={a?.source === "legacy"} /></td>
                      <td className="left">{item.zone ? <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}><span className={`zone-dot ${item.zone}`} />{ZONE_LABEL[item.zone]}</span> : <span className="faint">—</span>}</td>
                      <td className="left">{a?.positionAction && a.source !== "legacy" ? ACTION_LABEL[a.positionAction.action] || a.positionAction.action : <span className="faint">—</span>}</td>
                      <td>{isNum(a?.conviction) ? a!.conviction : <span className="faint">—</span>}</td>
                      <td className={a && Date.now() - a.createdAt > 30 * 86400_000 ? "faint" : ""}>{a ? ago(a.createdAt) : <span className="faint">never</span>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <aside className="stack side">
        <div className="card card-pad" style={{ display: "grid", gap: 10 }}>
          <div className="card-title">Run analysis</div>
          <button className="btn ai" onClick={() => onAnalyze()}><Icon name="sparkles" size={15} /> AInalyze all ({state.items.length})</button>
          {stale.length > 0 && <button className="btn ai-outline" onClick={() => onAnalyze(stale)}>Only missing / older than 30 days ({stale.length})</button>}
          <div className="faint" style={{ fontSize: "0.86em", lineHeight: 1.5 }}>{agentName && agentLastSeen ? <b>{agentName}</b> : "Agent"} {agentLastSeen ? `last checked in ${ago(agentLastSeen)}` : "has not connected yet — see Settings → AI agent"}.</div>
        </div>
        <div className="card card-pad">
          <div className="card-title" style={{ marginBottom: 6 }}>Jobs</div>
          {jobs.length === 0 && <div className="faint">No jobs yet.</div>}
          {jobs.slice(0, 12).map(job => (
            <div key={job.id} className="job">
              <div style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <b>#{job.id} · {job.scope === "all" ? `all (${job.symbols.length})` : job.symbols.slice(0, 4).join(", ") + (job.symbols.length > 4 ? "…" : "")}</b>
                <span className={`pill ${job.status === "completed" ? "up" : job.status === "failed" ? "down" : job.status === "cancelled" ? "" : "ai"}`} style={{ height: 20 }}>{job.status.replace("_", " ")}</span>
              </div>
              {(job.status === "in_progress" || job.status === "pending") && <div className="progress"><span style={{ width: `${(job.progress.done / Math.max(1, job.progress.total)) * 100}%` }} /></div>}
              <div className="faint" style={{ display: "flex", justifyContent: "space-between" }}>
                <span>{dateTime(job.createdAt)} · {job.progress.done}/{job.progress.total}{job.agent ? ` · ${job.agent}` : ""}</span>
                {(job.status === "pending" || job.status === "in_progress") && <button className="btn ghost sm" onClick={() => onCancelJob(job.id)}>Cancel</button>}
              </div>
              {job.error && <div className="down" style={{ fontSize: "0.86em" }}>{job.error}</div>}
            </div>
          ))}
        </div>
        <div className="card card-pad notice" style={{ lineHeight: 1.55 }}>
          <b>How AInalyze works</b><br />
          A click creates a job. Your agent polls <code>/api/agent/poll</code>, receives one scripted prompt per symbol (with your position, technicals and the previous view) plus a portfolio-level prompt, researches each symbol separately, and posts the JSON back as each one finishes. Results appear here live.
        </div>
      </aside>
    </div>
  );
}
