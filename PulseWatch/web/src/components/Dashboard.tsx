import { useEffect, useMemo, useState } from "react";
import type { AppState, Item, JobView } from "../api.ts";
import { usePersistentState } from "../api.ts";
import { ago, countdown, date, isNum, money, PHASE_LABEL, pct, plainPct, price, signedMoney, tone } from "../format.ts";
import { Change, Flash, Icon, InfoTip, Logo, Seg } from "./ui.tsx";
import { PortfolioChart, PORTFOLIO_RANGES, usePortfolioHistory, type PortfolioRange } from "./charts.tsx";

// ───────────────────────────── market status ─────────────────────────────

export function MarketStatus({ state, connected }: { state: AppState; connected: boolean }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const c = state.clock;
  return (
    <div className="market">
      <span className={`phase ${c.phase}`}><span className={`dot${c.phase === "regular" ? " pulse" : ""}`} />{PHASE_LABEL[c.phase]}{c.earlyClose ? " · early close" : ""}</span>
      <span className="sep" />
      <span className="muted num">{PHASE_LABEL[c.nextPhase].replace("Market ", "")} in <b style={{ color: "var(--text-1)" }}>{countdown(c.nextChangeAt, now)}</b></span>
      <span className="sep" />
      <SyncIndicator state={state} connected={connected} now={now} />
    </div>
  );
}

/**
 * Top-bar glance, visible on every page: today's P/L, how much of the watchlist has fresh AI research, and the next
 * earnings date among your symbols.
 */
export function TopStats({ state, onShowAi, onOpen }: { state: AppState; onShowAi: () => void; onOpen: (symbol: string) => void }) {
  const s = state.summary;
  const researched = state.items.filter(item => item.analysis && item.analysis.source !== "legacy");
  const fresh = researched.filter(item => Date.now() - item.analysis!.createdAt < 30 * 86400_000).length;
  const stale = state.items.length - fresh;
  return (
    <div className="top-stats">
      {s.holdings > 0 && (
        <span className="top-stat" title={`Today's change of your holdings: ${signedMoney(s.dayChange)} (${pct(s.dayChangePct)})${s.extChange ? `\nPre/after-hours: ${signedMoney(s.extChange)}` : ""}`}>
          <span className="faint">Today</span>
          <Flash value={s.dayChange}><b className={`num ${tone(s.dayChange)}`}>{signedMoney(s.dayChange, 0)}</b></Flash>
          <span className={`num ${tone(s.dayChangePct)}`}>{pct(s.dayChangePct)}</span>
        </span>
      )}
      <button className="top-stat" onClick={onShowAi} title={`${fresh} of ${state.items.length} symbols have AInalyze research from the last 30 days${stale ? `; ${stale} missing or older. Open AI research to refresh them.` : "."}`}>
        <Icon name="sparkles" size={13} /><span className="faint">AI coverage</span>
        <b className="num">{fresh}/{state.items.length}</b>
        {stale > 0 && <span className="pill warn" style={{ height: 18, padding: "0 6px" }}>{stale} stale</span>}
      </button>
      <EarningsChip items={state.items} onOpen={onOpen} />
    </div>
  );
}

// ───────────── earnings countdown (Dublin time) ─────────────
const DUBLIN = "Europe/Dublin";
const dublinDay = (ts: number) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: DUBLIN, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(ts).map(part => [part.type, part.value]));
  return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)) / 86400_000;
};
const dublinDate = new Intl.DateTimeFormat("en-IE", { timeZone: DUBLIN, weekday: "short", day: "numeric", month: "short" });
const dublinTime = new Intl.DateTimeFormat("en-IE", { timeZone: DUBLIN, hour: "2-digit", minute: "2-digit", timeZoneName: "short" });
const TIMING_LABEL = { bmo: "before US open", amc: "after US close" } as const;

/** Colour by the soonest earnings: today = pulsing red, tomorrow = red, < 4 days = yellow, 4–7 days = green, later = blue */
function earningsLevel(days: number) {
  return days <= 0 ? "today" : days === 1 ? "tomorrow" : days < 4 ? "soon" : days <= 7 ? "week" : "later";
}
const inDays = (days: number) => (days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days}d`);

function EarningsChip({ items, onOpen }: { items: Item[]; onOpen: (symbol: string) => void }) {
  const [, tick] = useState(0);
  useEffect(() => { const id = setInterval(() => tick(value => value + 1), 60_000); return () => clearInterval(id); }, []); // roll over at midnight
  const today = dublinDay(Date.now());
  const upcoming = items
    .filter(item => item.nextEarnings && dublinDay(item.nextEarnings) >= today)
    .sort((a, b) => a.nextEarnings! - b.nextEarnings!)
    .map(item => ({ item, days: dublinDay(item.nextEarnings!) - today }));
  if (!upcoming.length) return null;
  const first = upcoming[0];
  const sameDay = upcoming.filter(entry => entry.days === first.days).length;
  const level = earningsLevel(first.days);
  return (
    <div className="earnings-chip-wrap">
      <button className={`top-stat earnings-chip ${level}`} onClick={() => onOpen(first.item.symbol)} aria-label={`Next earnings: ${first.item.symbol} ${inDays(first.days)}`}>
        <span className="earnings-label">Earnings</span>
        <b>{first.item.symbol}</b>{sameDay > 1 && <span className="earnings-more">+{sameDay - 1}</span>}
        <span>{inDays(first.days)}</span>
      </button>
      <div className="earnings-pop" role="tooltip">
        <div className="infotip-title">Next earnings · Dublin time</div>
        {upcoming.slice(0, 5).map(({ item, days }) => {
          const timing = item.nextEarningsTiming as keyof typeof TIMING_LABEL | null;
          return (
            <button key={item.symbol} className="earnings-row" onClick={() => onOpen(item.symbol)}>
              <span className={`earnings-dot ${earningsLevel(days)}`} />
              <b className="earnings-sym">{item.symbol}</b>
              <span className="earnings-when">
                {dublinDate.format(item.nextEarnings!)}
                <span className="faint"> · {timing ? `${dublinTime.format(item.nextEarnings!)}, ${TIMING_LABEL[timing]}` : "time not announced"}</span>
              </span>
              <span className={`earnings-in ${earningsLevel(days)}`}>{inDays(days)}</span>
              {item.position && item.position.shares > 0 ? <span className="pill" style={{ height: 18, padding: "0 6px" }}>held</span> : <span className="pill" style={{ height: 18, padding: "0 6px", opacity: 0.6 }}>watch</span>}
            </button>
          );
        })}
        {upcoming.length > 5 && <div className="faint" style={{ fontSize: "0.85em", paddingTop: 4 }}>+{upcoming.length - 5} more later</div>}
      </div>
    </div>
  );
}

function shortAge(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/**
 * "Last update" indicator. Green = prices refreshed on schedule, amber = late or some symbols stale,
 * blinking red = sync stalled (providers failing, server unreachable or live connection lost).
 */
function SyncIndicator({ state, connected, now }: { state: AppState; connected: boolean; now: number }) {
  // Correct for clock differences between the server and this browser
  const skew = useMemo(() => Date.now() - state.generatedAt, [state.generatedAt]);
  const sync = state.sync;
  const interval = Math.max(5, sync.intervalSec) * 1000;
  const age = sync.lastSuccessAt ? now - (sync.lastSuccessAt + skew) : null;
  const live = state.providers.find(provider => provider.name === "Alpaca")?.ok;
  const symbols = state.items.length;

  let level: "ok" | "lag" | "down" | "idle"; let label: string; let reason: string;
  if (!connected) { level = "down"; label = "Disconnected"; reason = "The live connection to the PulseWatch server is lost — reconnecting."; }
  else if (!symbols) { level = "idle"; label = "No symbols"; reason = "Add symbols to start syncing prices."; }
  else if (age === null) {
    level = sync.lastAttemptAt ? "down" : "idle"; label = sync.lastAttemptAt ? "No market data" : "Syncing…";
    reason = sync.lastError || "Waiting for the first price refresh.";
  } else if (age <= interval * 2.5 + 10_000) {
    level = sync.stale > 0 ? "lag" : "ok"; label = `${live ? "Real-time" : "Delayed"} · ${shortAge(age)}`;
    reason = sync.stale > 0 ? `${sync.stale} of ${symbols} symbols have no fresh quote.` : `All ${symbols} symbols in sync with the market.`;
  } else if (age <= interval * 6 + 30_000) {
    level = "lag"; label = `Late · ${shortAge(age)}`; reason = `Last refresh is overdue (expected every ${sync.intervalSec}s).${sync.lastError ? ` ${sync.lastError}` : ""}`;
  } else {
    level = "down"; label = `Sync stalled · ${shortAge(age)}`; reason = sync.lastError ? `Price refresh failing: ${sync.lastError}` : `No price refresh for ${shortAge(age).replace(" ago", "")} (expected every ${sync.intervalSec}s).`;
  }
  const providers = state.providers.map(provider => `${provider.ok ? "●" : "○"} ${provider.name}: ${provider.note || provider.lastError || (provider.ok ? "ok" : "unavailable")}`).join("\n");
  const tip = [
    reason, "",
    `Last successful update: ${sync.lastSuccessAt ? new Date(sync.lastSuccessAt + skew).toLocaleTimeString() : "never"}`,
    `Last attempt: ${sync.lastAttemptAt ? new Date(sync.lastAttemptAt + skew).toLocaleTimeString() : "—"} · refresh every ${sync.intervalSec}s (${PHASE_LABEL[state.clock.phase].toLowerCase()})`,
    "", providers,
  ].join("\n");
  return (
    <span className="tip below" data-tip={tip} style={{ whiteSpace: "pre-line" }}>
      <span className={`sync ${level}`} role="status" aria-live="polite"><span className="sync-dot" />{label}</span>
    </span>
  );
}

// ───────────────────────────── KPI cards ─────────────────────────────

export function Kpis({ state, theme, onCash }: { state: AppState; theme: string; onCash: () => void }) {
  const s = state.summary;
  const [range, setRange] = usePersistentState<PortfolioRange>("pw.kpiRange", "3M");
  const history = usePortfolioHistory(range, Math.floor(state.generatedAt / 300_000));
  const winners = state.items.filter(item => (item.position?.unrealized ?? 0) > 0).length;
  const losers = state.items.filter(item => (item.position?.unrealized ?? 0) < 0).length;
  const gainSum = state.items.reduce((sum, item) => sum + Math.max(0, item.position?.unrealized ?? 0), 0);
  const lossSum = state.items.reduce((sum, item) => sum + Math.min(0, item.position?.unrealized ?? 0), 0);
  const phase = state.clock.phase;
  const extActive = phase !== "regular" && Math.abs(s.extChange) > 0.005;
  return (
    <div className="stack">
      <div className="kpis">
        <div className="card kpi hero">
          <div>
            <div className="kpi-label"><Icon name="wallet" size={15} /> Portfolio value <InfoTip title="Portfolio value" text={<>Holdings + cash in the brokerage account. Holdings = shares × latest price, summed over all positions (symbols without a quote are counted at cost).{"\n\n"}<b>Cash</b> is kept as a ledger: deposits, withdrawals, buys paid from cash and sales kept as cash. Click it to record a change or set the balance. CSV imports never change it.{"\n\n"}<b>Base value</b> is your cost basis: what you paid for the shares you still hold, including commissions.{"\n\n"}<b>EUR value</b> converts the live USD value at the ECB euro reference rate. ECB publishes it once per working day at about 16:00 CET; PulseWatch picks the new rate up automatically.</>} /></div>
            <div className="kpi-value num"><Flash value={s.totalValue}>{money(s.totalValue)}</Flash></div>
            <EurValue usd={s.totalValue} fx={s.fx} />
          </div>
          <div className="kpi-sub">
            <span>Holdings <b className="num">{money(s.marketValue, 0)}</b></span>
            <button className="kpi-cash" onClick={onCash} title="Cash in the brokerage account: record a deposit / withdrawal or set the balance">
              Cash <b className={`num ${s.cash < 0 ? "down" : ""}`}><Flash value={s.cash}>{money(s.cash, 0)}</Flash></b>{s.totalValue > 0 && <span className="faint"> ({s.cashWeight.toFixed(1)}%)</span>} <Icon name="edit" size={12} />
            </button>
            <span>Base value <b className="num">{money(s.costBasis)}</b></span>
            <span>{s.holdings} holdings · {s.watching} watching</span>
            {s.unpriced > 0 && <span className="pill warn">{s.unpriced} unpriced</span>}
          </div>
        </div>
        <div className="card kpi">
          <div>
            <div className="kpi-label">Unrealized P/L <InfoTip title="Unrealized P/L" text={<>Market value minus cost basis across all open positions: the gain or loss you would realise if you sold everything now.{"\n\n"}The pill is the return on your cost basis. Winners and losers add up the positions currently above and below their average price; the bar shows that split.</>} /></div>
            <div className={`kpi-value num ${tone(s.unrealized)}`}><Flash value={s.unrealized}>{signedMoney(s.unrealized)}</Flash></div>
          </div>
          <div className="kpi-sub">
            <span className={`pill ${tone(s.unrealizedPct)}`}>{pct(s.unrealizedPct)}</span>
            <span><b className="up num">{signedMoney(gainSum, 0)}</b> in {winners} winners</span>
            <span><b className="down num">{signedMoney(lossSum, 0)}</b> in {losers} losers</span>
          </div>
          <div className="meter" aria-hidden>
            <span style={{ width: `${(gainSum / ((gainSum - lossSum) || 1)) * 100}%`, background: "var(--up)" }} />
            <span style={{ flex: 1, background: "var(--down)" }} />
          </div>
        </div>
        <div className="card kpi">
          <div>
            <div className="kpi-label">Today <InfoTip title="Today" text={<>How much your holdings moved since the previous regular-session close (shares × today's price change), summed over all positions.{"\n\n"}▲ / ▼ count the symbols (holdings and watchlist) trading above / below yesterday's close. Pre-market and after-hours moves are not included here.</>} /></div>
            <div className={`kpi-value num ${tone(s.dayChange)}`}><Flash value={s.dayChange}>{signedMoney(s.dayChange)}</Flash></div>
          </div>
          <div className="kpi-sub">
            <span className={`pill ${tone(s.dayChangePct)}`}>{pct(s.dayChangePct)}</span>
            <span><b className="up">▲ {s.advancers}</b> · <b className="down">▼ {s.decliners}</b> symbols</span>
          </div>
        </div>
        <div className="card kpi">
          <div>
            <div className="kpi-label">{phase === "premarket" ? "Pre-market" : phase === "regular" ? "Extended hours" : "After-hours"} <InfoTip title="Extended hours" text={<>Pre-market (04:00–09:30 ET) and after-hours (16:00–20:00 ET) quotes applied to your holdings, compared with the last regular-session close.{"\n\n"}<b>Implied value</b> is your portfolio value if the extended-hours prices held. Not included in the Today figure. Extended-hours prices are thinly traded and can be volatile.</>} /></div>
            <div className={`kpi-value num ${extActive ? tone(s.extChange) : "faint"}`}>{extActive ? <Flash value={s.extChange}>{signedMoney(s.extChange)}</Flash> : "—"}</div>
          </div>
          <div className="kpi-sub">
            {extActive ? <span className={`pill ${tone(s.extChangePct)}`}>{pct(s.extChangePct)}</span> : <span>{phase === "regular" ? "Regular session in progress" : "No extended-hours trades yet"}</span>}
            {extActive && <span>Implied value <b className="num">{money(s.totalValue + s.extChange, 0)}</b></span>}
          </div>
        </div>
        <div className="card kpi">
          <div>
            <div className="kpi-label">Realized P/L <InfoTip title="Realized P/L" text={<>Gains or losses locked in by your recorded SELL transactions: (sell price − average price at that time) × shares, minus commission.{"\n\n"}<b>Total P/L</b> = realized + unrealized.</>} /></div>
            <div className={`kpi-value num ${tone(s.realized)}`}>{s.realized ? signedMoney(s.realized) : "$0.00"}</div>
          </div>
          <div className="kpi-sub">
            <span>Total P/L <b className={`num ${tone(s.realized + s.unrealized)}`}>{signedMoney(s.realized + s.unrealized, 0)}</b></span>
          </div>
        </div>
      </div>
      <div className="card">
        <div className="card-head">
          <div className="card-title"><Icon name="chart" size={15} /> Portfolio value vs. base value <InfoTip title="Portfolio value vs. base value" text={<>Blue: what your holdings were worth each day, using your share count on that day and that day's closing price. Grey: your cost basis on that day.{"\n\n"}The gap between the lines is your unrealized P/L; steps in the grey line are buys and sells. Rebuilt from your transactions, so it stays correct after you edit them.</>} /></div>
          <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
            <div className="chart-legend"><span><i style={{ background: "var(--accent)" }} />Market value</span><span><i style={{ background: "var(--text-3)" }} />Cost basis</span></div>
            <Seg value={range} options={[...PORTFOLIO_RANGES]} onChange={setRange} />
          </div>
        </div>
        <div style={{ padding: "0 12px 10px" }}>
          <PortfolioChart data={history} theme={theme} mode="value" height="chart-box short" />
          {history?.missing && history.missing.length > 0 && <div className="faint" style={{ fontSize: "0.82em", padding: "4px 8px" }}>No price history yet for {history.missing.join(", ")} — valued at cost in this chart.</div>}
        </div>
      </div>
    </div>
  );
}

/** Small EUR line under the portfolio value, converted at the ECB reference rate. */
function EurValue({ usd, fx }: { usd: number; fx: AppState["summary"]["fx"] }) {
  if (!fx || !(fx.usdPerEur > 0)) return <div className="kpi-eur faint">EUR rate loading…</div>;
  const eur = usd / fx.usdPerEur;
  const stale = Date.now() - new Date(`${fx.date}T16:00:00+01:00`).getTime() > 4 * 86400_000; // > a long weekend old
  return (
    <div className={`kpi-eur num${stale ? " stale" : ""}`} title={`1 EUR = ${fx.usdPerEur} USD · ECB reference rate of ${fx.date}${stale ? " (rate looks old — check Settings → providers)" : ""}`}>
      ≈ <Flash value={eur}>{new Intl.NumberFormat("en-IE", { style: "currency", currency: "EUR" }).format(eur)}</Flash>
      <span className="faint"> · ECB {fx.usdPerEur.toFixed(4)} · {new Date(`${fx.date}T12:00:00Z`).toLocaleDateString(undefined, { day: "numeric", month: "short" })}</span>
    </div>
  );
}

// ───────────────────────────── sidebar ─────────────────────────────

export function Sidebar({ state, jobs, agentLastSeen, agentName, selected, onAnalyze, onOpen, onCancelJob, onShowAi }: {
  state: AppState; jobs: JobView[]; agentLastSeen: number | null; agentName: string | null; selected: Set<string>;
  onAnalyze: (symbols?: string[]) => void; onOpen: (symbol: string) => void; onCancelJob: (id: number) => void; onShowAi: () => void;
}) {
  const held = state.items.filter(item => item.position && item.position.shares > 0 && isNum(item.position.value));
  const allocation = useMemo(() => {
    const sorted = [...held].sort((a, b) => b.position!.weight - a.position!.weight);
    const top = sorted.slice(0, 10);
    const rest = sorted.slice(10);
    return { top, rest: rest.reduce((sum, item) => sum + item.position!.weight, 0), restCount: rest.length };
  }, [held]);
  const movers = useMemo(() => {
    const quoted = state.items.filter(item => item.quote);
    const sorted = [...quoted].sort((a, b) => b.quote!.changePct - a.quote!.changePct);
    return { up: sorted.slice(0, 4).filter(item => item.quote!.changePct > 0), down: sorted.reverse().slice(0, 4).filter(item => item.quote!.changePct < 0) };
  }, [state.items]);
  const earnings = useMemo(() => state.items
    .filter(item => item.nextEarnings && item.nextEarnings > Date.now() - 86400_000 && item.nextEarnings < Date.now() + 30 * 86400_000)
    .sort((a, b) => a.nextEarnings! - b.nextEarnings!).slice(0, 6), [state.items]);
  const activeJob = jobs.find(job => job.status === "in_progress") || jobs.find(job => job.status === "pending");
  const lastDone = jobs.find(job => job.status === "completed");
  const agentOnline = agentLastSeen && Date.now() - agentLastSeen < 15 * 60_000;
  const max = Math.max(...allocation.top.map(item => item.position!.weight), allocation.rest, 1);

  return (
    <aside className="stack side">
      <div className="card ai-panel card-pad" style={{ display: "grid", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div className="card-title" style={{ color: "var(--ai)" }}><Icon name="sparkles" size={15} /> AInalyze <InfoTip title="AInalyze" text={<>Queues research for your external AI agent. <b>AInalyze all</b> covers every symbol plus a portfolio review; <b>Selected</b> covers the rows you ticked.{"\n\n"}The agent picks the job up over the API, researches each symbol (news, earnings, analyst targets) and posts ratings, fair values and zones back. Agent online = it checked in within the last few minutes.</>} /></div>
          <span className={`pill ${agentOnline ? "up" : ""}`} style={{ height: 22 }} title={agentLastSeen ? `Last check-in ${ago(agentLastSeen)}${agentName ? ` by ${agentName}` : ""}` : "No agent has connected yet: Settings → AI agent connection"}><span className="dot" /> Agent {agentOnline ? "online" : agentLastSeen ? `seen ${ago(agentLastSeen)}` : "not connected"}</span>
        </div>
        {agentName && agentLastSeen && <div className="faint" style={{ fontSize: "0.84em", marginTop: -6, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={agentName}><Icon name="brain" size={12} /> {agentName}</div>}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
          <button className="btn ai" onClick={() => onAnalyze()} disabled={!state.items.length}><Icon name="sparkles" size={15} /> AInalyze all</button>
          <button className="btn ai-outline" onClick={() => onAnalyze([...selected])} disabled={!selected.size}>Selected ({selected.size})</button>
        </div>
        {activeJob ? (
          <div className="job" style={{ borderBottom: 0, paddingBottom: 0 }}>
            <div style={{ display: "flex", justifyContent: "space-between" }}>
              <b>Job #{activeJob.id} · {activeJob.scope === "all" ? "all symbols" : activeJob.symbols.join(", ").slice(0, 40)}</b>
              <span className={`pill ${activeJob.status === "in_progress" ? "ai" : "warn"}`} style={{ height: 20 }}>{activeJob.status === "in_progress" ? "Running" : "Waiting for agent"}</span>
            </div>
            <div className="progress"><span style={{ width: `${(activeJob.progress.done / Math.max(1, activeJob.progress.total)) * 100}%` }} /></div>
            <div className="faint" style={{ display: "flex", justifyContent: "space-between" }}>
              <span>{activeJob.progress.done}/{activeJob.progress.total} symbols{activeJob.progress.portfolioRequired ? ` · portfolio ${activeJob.progress.portfolioDone ? "✓" : "pending"}` : ""}</span>
              <button className="btn ghost sm" onClick={() => onCancelJob(activeJob.id)}>Cancel</button>
            </div>
          </div>
        ) : (
          <div className="faint" style={{ fontSize: "0.88em", lineHeight: 1.5 }}>
            {lastDone ? <>Last analysis {ago(lastDone.completedAt)} · {lastDone.progress.total} symbols.</> : "No analysis yet."} Select rows in the table to analyse a subset.
          </div>
        )}
        {state.portfolioAnalysis && (
          <button className="notice ai" style={{ textAlign: "left", cursor: "pointer", font: "inherit" }} onClick={onShowAi}>
            <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 4 }}>
              <b>Portfolio review</b>
              <span className="faint">{date(state.portfolioAnalysis.createdAt)}</span>
            </div>
            <div style={{ display: "-webkit-box", WebkitLineClamp: 4, WebkitBoxOrient: "vertical", overflow: "hidden", fontSize: "0.92em" }}>{state.portfolioAnalysis.summary}</div>
          </button>
        )}
      </div>

      {held.length > 0 && (
        <div className="card card-pad">
          <div className="card-title" style={{ marginBottom: 10 }}><Icon name="layers" size={15} /> Allocation <InfoTip title="Allocation" text="Share of total portfolio value held in each position (largest first). Positions beyond the top 10 are grouped as “more”. A warning appears if one name dominates the portfolio." /></div>
          {allocation.top.map(item => (
            <div key={item.symbol} className="alloc-row" onClick={() => onOpen(item.symbol)} title={`${item.name}: ${money(item.position!.value, 0)}`}>
              <b>{item.symbol}</b>
              <span className="alloc-bar"><span style={{ width: `${(item.position!.weight / max) * 100}%` }} /></span>
              <span className="num" style={{ textAlign: "right" }}>{plainPct(item.position!.weight)}</span>
            </div>
          ))}
          {allocation.restCount > 0 && (
            <div className="alloc-row" style={{ cursor: "default" }}>
              <span className="muted">+{allocation.restCount} more</span>
              <span className="alloc-bar"><span style={{ width: `${(allocation.rest / max) * 100}%`, background: "var(--text-3)" }} /></span>
              <span className="num muted" style={{ textAlign: "right" }}>{plainPct(allocation.rest)}</span>
            </div>
          )}
          {allocation.top[0] && allocation.top[0].position!.weight > 25 && <div className="notice warn" style={{ marginTop: 10, fontSize: "0.86em" }}>⚠ {allocation.top[0].symbol} is {plainPct(allocation.top[0].position!.weight)} of the portfolio — high single-name concentration.</div>}
        </div>
      )}

      <div className="card card-pad">
        <div className="card-title" style={{ marginBottom: 6 }}>Today's movers <InfoTip title="Today's movers" text="Holdings and watchlist symbols with the biggest % change vs. the previous regular close, gainers and losers. Click one to open its details." /></div>
        {[...movers.up, ...movers.down].length === 0 && <div className="faint">No price moves yet.</div>}
        {movers.up.map(item => <MoverRow key={item.symbol} item={item} onOpen={onOpen} />)}
        {movers.up.length > 0 && movers.down.length > 0 && <div className="list-divider" />}
        {movers.down.map(item => <MoverRow key={item.symbol} item={item} onOpen={onOpen} />)}
      </div>

      {earnings.length > 0 && (
        <div className="card card-pad">
          <div className="card-title" style={{ marginBottom: 6 }}><Icon name="calendar" size={15} /> Earnings · next 30 days <InfoTip title="Upcoming earnings" text="Next scheduled earnings dates in the coming 30 days for your symbols, from the TradingView data feed (not from AI). Prices often move sharply around earnings." /></div>
          {earnings.map(item => (
            <div key={item.symbol} className="mover" onClick={() => onOpen(item.symbol)}>
              <Logo symbol={item.symbol} src={item.logo} />
              <div><b>{item.symbol}</b> {item.position && item.position.shares > 0 ? <span className="faint">· {plainPct(item.position.weight)}</span> : <span className="faint">· watching</span>}</div>
              <span className="num muted">{date(item.nextEarnings, { weekday: "short", month: "short", day: "numeric" })}</span>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}

function MoverRow({ item, onOpen }: { item: Item; onOpen: (symbol: string) => void }) {
  return (
    <div className="mover" onClick={() => onOpen(item.symbol)}>
      <Logo symbol={item.symbol} src={item.logo} />
      <div style={{ minWidth: 0 }}>
        <div><b>{item.symbol}</b> <span className="faint num">{price(item.quote?.price)}</span></div>
        {item.position && item.position.shares > 0 && <div className="faint" style={{ fontSize: "0.84em" }}>position <span className={tone(item.position.dayChange)}>{signedMoney(item.position.dayChange, 0)}</span></div>}
      </div>
      <span className={`chg-badge ${tone(item.quote?.changePct)}`} style={{ minWidth: 70 }}><Change value={item.quote?.changePct} percent /></span>
    </div>
  );
}


