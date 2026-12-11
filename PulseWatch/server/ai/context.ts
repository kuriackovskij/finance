/**
 * Portfolio context for each symbol prompt: the facts an analyst needs to judge how THIS position fits THIS portfolio,
 * without sending the whole portfolio with every symbol. Concentration, sector/industry overlap, correlation and risk
 * contribution, the investor's history with the name, and sizing anchors.
 */
import type { AppState } from "../state.ts";
import { barsFor } from "../portfolio.ts";

type Item = AppState["items"][number];

const RISK_WINDOW = 90; // trading days used for correlation / beta / risk contribution

const money = (value: number | null | undefined, digits = 0) =>
  value === null || value === undefined || !Number.isFinite(value) ? "n/a" : `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const signed = (value: number, digits = 0) => `${value >= 0 ? "+" : "−"}${money(Math.abs(value), digits)}`;
const pc = (value: number, digits = 1) => `${value.toFixed(digits)}%`;

function stats(xs: number[], ys: number[]) {
  const n = xs.length;
  const mx = xs.reduce((a, b) => a + b, 0) / n; const my = ys.reduce((a, b) => a + b, 0) / n;
  let cov = 0; let vx = 0; let vy = 0;
  for (let i = 0; i < n; i++) { cov += (xs[i] - mx) * (ys[i] - my); vx += (xs[i] - mx) ** 2; vy += (ys[i] - my) ** 2; }
  return { cov: cov / (n - 1), varX: vx / (n - 1), varY: vy / (n - 1), corr: vx && vy ? cov / Math.sqrt(vx * vy) : 0 };
}

export function buildPortfolioContext(state: AppState) {
  // Value every holding even when a live quote is missing (live value → last daily close → cost basis), so weights,
  // ranks and sector exposure stay meaningful before the market data has synced.
  const lastClose = (symbol: string) => barsFor(symbol, 1).at(-1)?.c ?? null;
  const valueOf = new Map<string, number>();
  for (const item of state.items) {
    const p = item.position;
    if (!p || p.shares <= 0) continue;
    const close = p.value === null || p.value === undefined ? lastClose(item.symbol) : null;
    valueOf.set(item.symbol, p.value ?? (close ? close * p.shares : p.costBasis));
  }
  const invested = [...valueOf.values()].reduce((a, b) => a + b, 0);
  const cash = state.summary.cash ?? 0;
  // Weights are shares of the whole portfolio: holdings + cash in the brokerage account
  const total = invested + Math.max(0, cash);
  const weightOf = (symbol: string) => (total ? ((valueOf.get(symbol) ?? 0) / total) * 100 : 0);
  const held = state.items.filter(item => valueOf.has(item.symbol)).sort((a, b) => weightOf(b.symbol) - weightOf(a.symbol));
  const estimated = held.some(item => item.position!.value === null || item.position!.value === undefined);
  const n = held.length;
  const equalWeight = n ? 100 / n : 0;
  const hhi = held.reduce((sum, item) => sum + (weightOf(item.symbol) / 100) ** 2, 0);
  const sectorOf = (item: Item) => item.sector || "Unclassified";
  const sectorWeight = new Map<string, number>();
  for (const item of held) sectorWeight.set(sectorOf(item), (sectorWeight.get(sectorOf(item)) || 0) + weightOf(item.symbol));

  // Daily returns per symbol over the risk window (holdings + every symbol we may be asked about)
  const returns = new Map<string, Map<string, number>>();
  for (const item of state.items) {
    const bars = barsFor(item.symbol, RISK_WINDOW + 1);
    const series = new Map<string, number>();
    for (let i = 1; i < bars.length; i++) if (bars[i - 1].c > 0) series.set(bars[i].date, bars[i].c / bars[i - 1].c - 1);
    returns.set(item.symbol, series);
  }
  const dates = [...new Set(held.flatMap(item => [...(returns.get(item.symbol)?.keys() ?? [])]))].sort().slice(-RISK_WINDOW);

  /** Value-weighted portfolio return per date (current weights), optionally excluding one symbol. */
  const portfolioSeries = (exclude?: string) => {
    const out = new Map<string, number>();
    for (const date of dates) {
      let sum = 0; let weight = 0;
      for (const item of held) {
        if (item.symbol === exclude) continue;
        const r = returns.get(item.symbol)?.get(date);
        if (r === undefined) continue;
        sum += r * weightOf(item.symbol); weight += weightOf(item.symbol);
      }
      if (weight > 0) out.set(date, sum / weight);
    }
    return out;
  };
  const whole = portfolioSeries();
  const paired = (a: Map<string, number>, b: Map<string, number>) => {
    const xs: number[] = []; const ys: number[] = [];
    for (const [date, value] of a) { const other = b.get(date); if (other !== undefined) { xs.push(value); ys.push(other); } }
    return { xs, ys };
  };
  const wholeValues = [...whole.values()];
  const portfolioVol = wholeValues.length > 20 ? Math.sqrt(stats(wholeValues, wholeValues).varX * 252) * 100 : null;
  const review = state.portfolioAnalysis;
  const reviewPayload = (review?.payload || {}) as { actions?: Array<{ symbol: string; action: string; priority?: string; rationale?: string }>; concentrationWarnings?: string[] };
  const totalCost = held.reduce((sum, item) => sum + item.position!.costBasis, 0);
  const totalUnrealized = invested - totalCost;

  // Reinvestment candidates: the best value (upside to PulseWatch fair value) among researched symbols with a buy view
  const candidates = state.items
    .filter(item => item.analysis && (item.analysis.upside ?? 0) > 5 && (item.analysis.source === "legacy" || ["buy", "strong_buy"].includes(item.analysis.rating ?? "")))
    .sort((a, b) => (b.analysis!.upside ?? 0) - (a.analysis!.upside ?? 0));
  const watchOnly = state.items.filter(item => !valueOf.has(item.symbol)).map(item => item.symbol);

  function section(item: Item): string[] {
    const lines: string[] = [];
    const p = valueOf.has(item.symbol) ? item.position! : null;
    const price = item.quote?.price ?? lastClose(item.symbol);
    lines.push("## Portfolio context (use it for positionAction and sizing; the rating itself is about the stock)");
    if (!n) { lines.push("- The investor holds no positions yet; treat this as a first purchase decision."); return lines; }

    const largest = held.slice(0, 5).map(h => `${h.symbol} ${pc(weightOf(h.symbol))}`).join(", ");
    lines.push(`- Portfolio: ${money(total)}${estimated ? " (some positions valued at the last close or cost — live quotes missing)" : ""} = ${money(invested)} in ${n} holdings + ${money(cash)} cash (${pc(total ? (Math.max(0, cash) / total) * 100 : 0)}); +${state.summary.watching} watch-only symbols; unrealized ${signed(totalUnrealized)} (${pc(totalCost ? (totalUnrealized / totalCost) * 100 : 0, 1)}). Equal weight would be ${pc(equalWeight)}; top-5 ${pc(held.slice(0, 5).reduce((s, h) => s + weightOf(h.symbol), 0))}; effective number of holdings ${(hhi ? 1 / hhi : 0).toFixed(1)} (1/HHI). Largest: ${largest}.`);

    if (p) {
      const rank = held.findIndex(h => h.symbol === item.symbol) + 1;
      const onePct = total / 100;
      lines.push(`- This position: #${rank} of ${n} by weight at ${pc(weightOf(item.symbol))} (${(weightOf(item.symbol) / (equalWeight || 1)).toFixed(1)}× equal weight). 1% of the portfolio ≈ ${money(onePct)}${price ? ` ≈ ${(onePct / price).toFixed(onePct / price < 10 ? 1 : 0)} shares` : ""}.`);
    } else if (price) {
      const two = total * 0.02; const five = total * 0.05;
      lines.push(`- Not held. A 2% starter position ≈ ${money(two)} ≈ ${(two / price).toFixed(two / price < 10 ? 1 : 0)} shares; 5% ≈ ${money(five)} ≈ ${(five / price).toFixed(0)} shares.`);
    }

    // Sector / industry overlap
    if (item.sector) {
      const peers = held.filter(h => h.symbol !== item.symbol && h.sector === item.sector);
      const sectorNow = sectorWeight.get(item.sector) || 0;
      const peerList = peers.slice(0, 6).map(h => `${h.symbol} ${pc(weightOf(h.symbol))}`).join(", ");
      lines.push(`- Sector ${item.sector}: ${pc(sectorNow)} of the portfolio across ${peers.length + (p ? 1 : 0)} holding(s)${p ? " incl. this one" : ""}${peers.length ? `. Other holdings in it: ${peerList}${peers.length > 6 ? ` +${peers.length - 6} more` : ""}` : ". No other holdings in this sector"}.`);
    } else {
      lines.push("- Sector: not known to PulseWatch yet; identify it yourself and judge the overlap with the largest holdings.");
    }
    if (item.industry) {
      const sameIndustry = held.filter(h => h.symbol !== item.symbol && h.industry === item.industry).map(h => h.symbol);
      if (sameIndustry.length) lines.push(`- Same industry (${item.industry}): ${sameIndustry.join(", ")}.`);
    }

    // Risk: correlation, beta, contribution to portfolio volatility
    const own = returns.get(item.symbol) ?? new Map();
    const rest = paired(own, portfolioSeries(item.symbol));
    if (rest.xs.length >= 40) {
      const r = stats(rest.xs, rest.ys);
      const beta = r.varY ? r.cov / r.varY : null;
      const ownVol = Math.sqrt(stats(rest.xs, rest.xs).varX * 252) * 100;
      let riskShare = "";
      if (p) {
        const withWhole = paired(own, whole);
        const s = stats(withWhole.xs, withWhole.ys);
        if (s.varY) riskShare = `; contributes ~${pc(Math.max(0, (weightOf(item.symbol) / 100) * (s.cov / s.varY) * 100), 0)} of portfolio volatility at ${pc(weightOf(item.symbol))} weight`;
      }
      const correlated = held.filter(h => h.symbol !== item.symbol).map(h => {
        const pair = paired(own, returns.get(h.symbol) ?? new Map());
        return pair.xs.length >= 40 ? { symbol: h.symbol, corr: stats(pair.xs, pair.ys).corr } : null;
      }).filter((x): x is { symbol: string; corr: number } => Boolean(x)).sort((a, b) => b.corr - a.corr).slice(0, 3);
      lines.push(`- Risk (${rest.xs.length} trading days): volatility ${pc(ownVol, 0)} vs portfolio ${portfolioVol ? pc(portfolioVol, 0) : "n/a"} (annualised); correlation with the rest of the portfolio ${r.corr.toFixed(2)}, beta ${beta?.toFixed(2) ?? "n/a"}${riskShare}.${correlated.length ? ` Moves most with: ${correlated.map(c => `${c.symbol} ${c.corr.toFixed(2)}`).join(", ")}.` : ""}`);
    } else {
      lines.push("- Risk: not enough shared price history yet for correlation/beta.");
    }

    // P/L contribution and the investor's history with this name
    if (p) {
      // As a share of portfolio VALUE: a ratio to total unrealized P/L explodes when the total is near zero
      if (p.unrealized !== null && p.unrealized !== undefined) lines.push(`- P/L: unrealized ${signed(p.unrealized)} (${pc((p.unrealized / (total || 1)) * 100, 1)} of portfolio value; portfolio total ${signed(totalUnrealized)}); today ${signed(p.dayChange ?? 0)} vs the portfolio's ${signed(state.summary.dayChange)}.`);
      const days = p.firstBuy ? Math.round((Date.now() - new Date(p.firstBuy).getTime()) / 86400_000) : null;
      const { low52, high52 } = item.technicals;
      const inRange = low52 && high52 && high52 > low52 ? ` Average cost ${money(p.avgCost, 2)} sits at ${pc(((p.avgCost - low52) / (high52 - low52)) * 100, 0)} of the 52-week range.` : "";
      lines.push(`- History: ${p.lots} transaction(s), first bought ${p.firstBuy?.slice(0, 10) ?? "n/a"}${days !== null ? ` (${days} days held)` : ""}; realized on this symbol ${signed(p.realized, 0)}.${inRange}`);
    } else if (item.position?.realized) {
      lines.push(`- History: previously held and fully sold; realized ${signed(item.position.realized)}.`);
    }

    // Cash and where money could go: the inputs for positionAction.moves
    lines.push("## Cash and reinvestment (for positionAction.amountUsd / moves)");
    lines.push(`- Cash available in the brokerage account: ${money(cash)}${price && cash > 0 ? ` ≈ ${(cash / price).toFixed(cash / price < 10 ? 1 : 0)} shares of ${item.symbol} at ${money(price, 2)}` : ""}.${cash <= 0 ? " No cash: a start/add must be funded by trimming a named holding." : ""}`);
    const others = candidates.filter(c => c.symbol !== item.symbol).slice(0, 6);
    if (others.length) {
      lines.push(`- Reinvestment candidates (best upside to PulseWatch fair value, buy-rated): ${others.map(c => `${c.symbol} ${c.analysis!.rating ? c.analysis!.rating.replace("_", " ") : "consensus"} ${c.analysis!.upside! >= 0 ? "+" : ""}${c.analysis!.upside!.toFixed(0)}% to FV, ${valueOf.has(c.symbol) ? `${pc(weightOf(c.symbol))} weight` : "not held"}`).join("; ")}.`);
    } else {
      lines.push("- No other symbol currently has a buy view with upside in PulseWatch; name a holding or watch-list symbol you consider better value, or keep proceeds as CASH.");
    }
    if (watchOnly.length) lines.push(`- Watch-list symbols (not held): ${watchOnly.slice(0, 15).join(", ")}${watchOnly.length > 15 ? ` +${watchOnly.length - 15} more` : ""}.`);

    // What the last portfolio-level review said about it
    if (review) {
      const action = reviewPayload.actions?.find(a => a.symbol === item.symbol);
      const warnings = (reviewPayload.concentrationWarnings || []).filter(w => w.includes(item.symbol));
      if (action || warnings.length) {
        const when = new Date(review.createdAt).toISOString().slice(0, 10);
        if (action) lines.push(`- Last portfolio review (${when}): ${action.action}${action.priority ? ` (${action.priority} priority)` : ""}: ${(action.rationale || "").slice(0, 240)}`);
        for (const warning of warnings.slice(0, 2)) lines.push(`- Concentration warning (${when}): ${warning.slice(0, 200)}`);
      }
    }
    return lines;
  }

  return { section, portfolioVol, sectorWeight, equalWeight, cash, invested, total };
}
