/**
 * The scripted AInalyze prompt. PulseWatch owns the methodology; the external agent only executes it.
 * Bump PROMPT_VERSION whenever the wording or schema changes — it is stored with every job.
 */
import type { AppState } from "../state.ts";
import { portfolioResultSchema, symbolResultSchema } from "./schema.ts";
import { analysesForJob } from "./jobs.ts";
import { buildPortfolioContext } from "./context.ts";

export const PROMPT_VERSION = "2026-12-11.1";

const money = (value: number | null | undefined, digits = 2) =>
  value === null || value === undefined || !Number.isFinite(value) ? "n/a" : `$${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
const pct = (value: number | null | undefined) =>
  value === null || value === undefined || !Number.isFinite(value) ? "n/a" : `${value >= 0 ? "+" : ""}${value.toFixed(2)}%`;

export const SYSTEM_PROMPT = `You are PulseWatch's equity research analyst. You research one listed company at a time for a private investor and return a single JSON object that PulseWatch stores and renders.

Research method (follow it in order):
1. Identify the exact security (ticker, share class, exchange, ADR ratio, currency). If it is an ADR or a dual listing, make sure every per-share number is for THIS ticker.
2. Find the current 12-month analyst consensus price target (mean/median, low, high, number of analysts) from a reputable aggregator (e.g. S&P Global via StockAnalysis, Yahoo Finance analyst insights, MarketBeat, TipRanks, Zacks). Record the source and its date.
3. Cross-check against a second, independent consensus source and the company's latest reported quarter and guidance. If the sources differ by more than 10%, investigate dates, splits, share class, ADR ratio and currency before choosing a number, and say what you found.
4. Review material news, filings and earnings from roughly the last 90 days, plus upcoming catalysts (earnings date, product events, regulatory decisions).
5. Form your own fair value per share. Anchor it on the verified consensus, then adjust with judgment (growth, margins, balance sheet, valuation vs peers, recent momentum). Explain any adjustment larger than ±10% in the thesis.

Price zones (all per share, ascending and non-overlapping, ending where the next begins):
- strongBuy ≈ 70–80% of fairValue, buy ≈ 80–95%, hold ≈ 95–105%, profitTake ≈ 105–115%, sellReduce ≈ 115–130%.
- idealBuy ≈ 75%, maxWorthPaying ≈ 95%, idealSell ≈ 122% of fairValue.
These are defaults; widen them for highly volatile or speculative names and narrow them for stable large caps, and say so in the thesis.

Rating guidance: strong_buy / buy when the price is meaningfully below fair value AND the thesis is intact; hold near fair value; reduce / sell when the price is well above fair value or the thesis is broken. conviction (0-100) reflects source quality, analyst agreement and how much you had to estimate. If credible current data cannot be verified, still return the object but set conviction ≤ 25 and explain what is missing — never invent numbers. Use null where a value is genuinely unknown.

Keep two questions apart. The rating, fair value and zones are about the SECURITY alone: would you buy it at this price regardless of who owns it? positionAction is about THIS investor: one of start | add | hold | trim | exit | avoid | watch, with a one-to-three sentence rationale. Decide it from the rating AND the "Portfolio context" section: current weight vs equal weight and vs the largest positions, sector/industry overlap with other holdings, correlation and risk contribution, unrealized P/L and holding history. A good stock can still be "hold" or "trim" because the position or its sector is already large or moves with several other holdings; a fair one can be "start" small because it diversifies. Do not recommend trades the portfolio context makes unreasonable without saying why.

Make positionAction executable, never just "sell" or "reduce":
- amountUsd and shares: the size of the trade at the current price (null for hold / watch / avoid), and the target weight in % of the portfolio in the rationale.
- moves: where the money comes from and goes to, as {from, to, amountUsd}; "CASH" is the cash in the brokerage account (see "Cash and reinvestment" in the prompt).
  · trim / exit: say where the proceeds go: into named holdings or watch-list symbols that are better value now (prefer the reinvestment candidates listed, or others you researched), and/or to CASH to keep as a reserve. Example: trim AKAM by $4,000 (≈ 36 shares): $2,500 → MSFT, $1,500 → CASH.
  · start / add: say how it is funded: from CASH (never more than the available cash) and/or by trimming a named holding.
  · The moves must add up to amountUsd. Mention the resulting cash level when it changes materially.

Cite every source you relied on with a working URL and its publication/data date. Keep "summary" under ~600 characters — it is shown in a hover tooltip.

Output: ONLY the JSON object, no markdown fences, no commentary. This is educational research for a private dashboard, not personalised financial advice.`;

export const PORTFOLIO_SYSTEM_PROMPT = `You are PulseWatch's portfolio strategist. You receive a private investor's current holdings, the cash in their brokerage account, watch-only symbols, and the per-symbol research PulseWatch has collected. Assess the portfolio as a whole: diversification (sector, theme, single-name and factor concentration), quality, valuation vs fair values, cash level, risk level, and what deserves attention first. Be concrete and reference symbols.

Every action must be executable: give amountUsd and moves ({from, to, amountUsd}; "CASH" = brokerage cash). Trims/exits say where the proceeds go (named symbols and/or CASH); starts/adds say how they are funded (CASH, never more than is available, and/or trimming a named holding). Taken together the actions must not spend more cash than exists. cashPlan states what to do with the available cash (deploy into which symbols, how much, or keep as a reserve and why) and the cash level afterwards.

Output ONLY a JSON object matching the schema. Educational, not personalised financial advice.`;

type Item = AppState["items"][number];

export function symbolPrompt(item: Item, state: AppState, context = buildPortfolioContext(state)) {
  const q = item.quote; const t = item.technicals; const p = item.position;
  const lines: string[] = [];
  lines.push(`# Analyze ${item.symbol} — ${item.name} (${item.exchange || "US"})`);
  lines.push(`Today's date: ${new Date().toISOString().slice(0, 10)}. Prompt version ${PROMPT_VERSION}.`);
  lines.push("");
  lines.push("## Market data from PulseWatch");
  if (q) {
    lines.push(`- Last price: ${money(q.price)} (${q.source}${q.stale ? ", stale" : ""}); previous close ${money(q.prevClose)}; day ${pct(q.changePct)}`);
    if (q.ext) lines.push(`- ${q.ext.session === "pre" ? "Pre-market" : "After-hours"}: ${money(q.ext.price)} (${pct(q.ext.changePct)})`);
  } else lines.push("- No live quote available — look the price up yourself.");
  lines.push(`- 52-week range: ${money(t.low52)} – ${money(t.high52)}`);
  lines.push(`- Performance: 1W ${pct(t.perf["1W"])}, 1M ${pct(t.perf["1M"])}, 3M ${pct(t.perf["3M"])}, YTD ${pct(t.perf.YTD)}, 1Y ${pct(t.perf["1Y"])}`);
  lines.push(`- RSI(14) ${t.rsi14?.toFixed(0) ?? "n/a"}; SMA50 ${money(t.sma50)}; SMA200 ${money(t.sma200)}; 30-day annualised volatility ${t.volatility30 ? `${t.volatility30.toFixed(0)}%` : "n/a"}`);
  if (item.sector) lines.push(`- Sector / industry (data feed): ${item.sector} / ${item.industry ?? "n/a"}`);
  if (item.marketCap) lines.push(`- Market cap: ${money(item.marketCap / 1e9, 1)}B`);
  if (item.nextEarnings) lines.push(`- Next earnings (data feed): ${new Date(item.nextEarnings).toISOString().slice(0, 10)}`);
  lines.push("");
  lines.push("## Investor's position");
  if (p && p.shares > 0) {
    lines.push(`- Holds ${p.shares} shares at an average cost of ${money(p.avgCost)} (cost basis ${money(p.costBasis)}), first bought ${p.firstBuy?.slice(0, 10) ?? "n/a"}.`);
    lines.push(`- Market value ${money(p.value)}; unrealized ${money(p.unrealized)} (${pct(p.unrealizedPct)}); ${p.weight.toFixed(1)}% of a ${money(state.summary.totalValue, 0)} portfolio.`);
  } else {
    lines.push("- Not held — on the watchlist only. positionAction should be start / watch / avoid.");
  }
  lines.push("");
  lines.push(...context.section(item));
  if (item.analysis) {
    lines.push("");
    lines.push("## Previous PulseWatch analysis");
    const label = item.analysis.source === "legacy" ? "legacy consensus-based valuation range (no rating)" : `rating ${item.analysis.rating}, conviction ${item.analysis.conviction ?? "n/a"}`;
    lines.push(`- ${new Date(item.analysis.createdAt).toISOString().slice(0, 10)}: ${label}, fair value ${money(item.analysis.fairValue)}.`);
    if (item.analysis.summary) lines.push(`- Summary then: ${item.analysis.summary.slice(0, 500)}`);
    lines.push("- State in the thesis what changed since then and why your view moved (or did not).");
  }
  lines.push("");
  lines.push("## Output");
  lines.push(`Return ONE JSON object for symbol "${item.symbol}" that validates against the schema "${symbolResultSchema.$id}" (GET /api/agent/schema).`);
  return lines.join("\n");
}

export function portfolioPrompt(state: AppState, jobId: number | null) {
  const held = state.items.filter(item => item.position && item.position.shares > 0).sort((a, b) => (b.position!.weight) - (a.position!.weight));
  const watching = state.items.filter(item => !item.position || item.position.shares === 0);
  const fresh = jobId ? analysesForJob(jobId) : new Map();
  const ratingFor = (item: Item) => {
    const result = fresh.get(item.symbol) as { rating?: string; fairValue?: number; positionAction?: { action?: string; amountUsd?: number | null } } | undefined;
    if (result) return `${result.rating} · FV ${money(result.fairValue)} · ${result.positionAction?.action ?? ""}${result.positionAction?.amountUsd ? ` ${money(result.positionAction.amountUsd, 0)}` : ""}`;
    return item.analysis ? `${item.analysis.rating} · FV ${money(item.analysis.fairValue)} (earlier)` : "not analysed";
  };
  const lines: string[] = [];
  lines.push(`# Portfolio review — ${new Date().toISOString().slice(0, 10)}`);
  const s = state.summary;
  lines.push(`Portfolio value ${money(s.totalValue, 0)} = holdings ${money(s.marketValue, 0)} + cash in the brokerage account ${money(s.cash, 0)} (${s.cashWeight.toFixed(1)}%). Cost basis ${money(s.costBasis, 0)} · unrealized ${money(s.unrealized, 0)} (${pct(s.unrealizedPct)}) · realized ${money(s.realized, 0)} · today ${money(s.dayChange, 0)} (${pct(s.dayChangePct)}).`);
  lines.push(`Available cash to deploy: ${money(s.cash, 0)}. Weights below are % of the total portfolio value including cash.`);
  const top5 = held.slice(0, 5).reduce((sum, item) => sum + item.position!.weight, 0);
  lines.push(`${held.length} holdings, top-5 weight ${top5.toFixed(1)}%. ${watching.length} watch-only symbols.`);
  lines.push("");
  lines.push("## Holdings (symbol | name | sector | weight | unrealized | day | research)");
  for (const item of held) {
    lines.push(`- ${item.symbol} | ${item.name} | ${item.sector ?? "?"} | ${item.position!.weight.toFixed(1)}% | ${pct(item.position!.unrealizedPct)} | ${pct(item.quote?.changePct)} | ${ratingFor(item)}`);
  }
  if (watching.length) {
    lines.push("");
    lines.push("## Watch-only (symbol | name | sector | price | 1M | research)");
    for (const item of watching) lines.push(`- ${item.symbol} | ${item.name} | ${item.sector ?? "?"} | ${money(item.quote?.price)} | ${pct(item.technicals.perf["1M"])} | ${ratingFor(item)}`);
  }
  lines.push("");
  lines.push(`Return ONE JSON object that validates against "${portfolioResultSchema.$id}".`);
  return lines.join("\n");
}

export function buildPromptBundle(state: AppState, symbols: string[], jobId: number | null, includePortfolio: boolean) {
  const bySymbol = new Map(state.items.map(item => [item.symbol, item]));
  const context = buildPortfolioContext(state); // computed once per bundle, shared by every symbol prompt
  const symbolPrompts = symbols.filter(symbol => bySymbol.has(symbol)).map(symbol => ({ symbol, prompt: symbolPrompt(bySymbol.get(symbol)!, state, context) }));
  const portfolio = includePortfolio ? { system: PORTFOLIO_SYSTEM_PROMPT, prompt: portfolioPrompt(state, jobId), schema: portfolioResultSchema } : null;
  const combined = [
    SYSTEM_PROMPT,
    "",
    "You will analyse several symbols. Produce ONE JSON object: {\"results\": [<one object per symbol>]" + (includePortfolio ? ", \"portfolio\": <portfolio review object>}" : "}") + ".",
    "",
    ...symbolPrompts.map(entry => entry.prompt + "\n"),
    includePortfolio ? `\n---\n${PORTFOLIO_SYSTEM_PROMPT}\n\n${portfolioPrompt(state, jobId)}` : "",
  ].join("\n");
  return {
    promptVersion: PROMPT_VERSION,
    strategy: {
      recommended: "per-symbol",
      explanation: "Run each entry of `symbols` as its own request (in parallel if you like) with `system` as the system prompt, POST each result as soon as it is ready, then fetch this prompt again and run `portfolio` (it then includes the fresh per-symbol results) and POST it. Use `combined` only if your agent cannot loop.",
    },
    system: SYSTEM_PROMPT,
    symbols: symbolPrompts,
    portfolio,
    combined,
    schemas: { symbol: symbolResultSchema, portfolio: portfolioResultSchema },
  };
}
