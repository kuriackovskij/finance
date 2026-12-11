/** JSON Schemas for what the external AI agent must POST back. Exposed at GET /api/agent/schema. */

const zone = {
  type: "object", additionalProperties: false, required: ["low", "high"],
  properties: { low: { type: "number" }, high: { type: "number" } },
};
const nullableString = { type: ["string", "null"] };
const nullableNumber = { type: ["number", "null"] };

export const RATINGS = ["strong_buy", "buy", "hold", "reduce", "sell"] as const;
export const ACTIONS = ["start", "add", "hold", "trim", "exit", "avoid", "watch"] as const;

/** One money movement: trim AKAM $3,000 into MSFT = { from: "AKAM", to: "MSFT", amountUsd: 3000 }. "CASH" = brokerage cash. */
const move = {
  type: "object", additionalProperties: false, required: ["from", "to", "amountUsd"],
  properties: {
    from: { type: "string", description: "Ticker sold/trimmed, or CASH (available brokerage cash)" },
    to: { type: "string", description: "Ticker bought/added, or CASH (keep the proceeds in the brokerage account)" },
    amountUsd: { type: "number", description: "Dollar amount moved (> 0)" },
  },
};
const moves = { type: "array", items: move, description: "Where the money comes from and goes to. Empty for hold/watch/avoid." };

export const symbolResultSchema = {
  $id: "pulsewatch.symbol-analysis.v3",
  type: "object",
  additionalProperties: false,
  required: [
    "symbol", "asOf", "rating", "conviction", "horizon", "fairValue", "analystConsensus", "zones", "idealBuy", "idealSell",
    "maxWorthPaying", "sector", "industry", "summary", "thesis", "bullCase", "bearCase", "catalysts", "risks", "positionAction", "earnings", "sources",
  ],
  properties: {
    symbol: { type: "string", description: "Ticker exactly as given in the prompt" },
    asOf: { type: "string", description: "Date of the research, YYYY-MM-DD" },
    rating: { type: "string", enum: RATINGS },
    conviction: { type: "integer", description: "0-100: how confident you are in the rating given source quality and agreement" },
    horizon: { type: "string", description: "Investment horizon the view applies to, e.g. '12 months'" },
    fairValue: { type: "number", description: "Your fair value per share in the quote currency (anchored on verified consensus, adjusted by judgment)" },
    analystConsensus: {
      type: "object", additionalProperties: false, required: ["mean", "low", "high", "analysts", "source", "date"],
      properties: { mean: nullableNumber, low: nullableNumber, high: nullableNumber, analysts: { type: ["integer", "null"] }, source: nullableString, date: nullableString },
    },
    zones: {
      type: "object", additionalProperties: false, required: ["strongBuy", "buy", "hold", "profitTake", "sellReduce"],
      properties: { strongBuy: zone, buy: zone, hold: zone, profitTake: zone, sellReduce: zone },
    },
    idealBuy: { type: "number" },
    idealSell: { type: "number" },
    maxWorthPaying: { type: "number" },
    sector: { type: "string" },
    industry: { type: "string" },
    summary: { type: "string", description: "2-4 sentence plain-English verdict shown in the dashboard tooltip (max ~600 chars)" },
    thesis: { type: "string", description: "The core investment thesis, one or two short paragraphs" },
    bullCase: { type: "array", items: { type: "string" } },
    bearCase: { type: "array", items: { type: "string" } },
    catalysts: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["event", "date"], properties: { event: { type: "string" }, date: nullableString } },
    },
    risks: { type: "array", items: { type: "string" } },
    positionAction: {
      type: "object", additionalProperties: false, required: ["action", "rationale", "amountUsd", "shares", "moves"],
      properties: {
        action: { type: "string", enum: ACTIONS },
        rationale: { type: "string", description: "1-3 sentences: what to do, how much, funded from / proceeds to where, and why" },
        amountUsd: { ...nullableNumber, description: "Size of the suggested trade in USD (null for hold/watch/avoid)" },
        shares: { ...nullableNumber, description: "Approximate number of shares for that amount at the current price" },
        moves,
      },
    },
    earnings: {
      type: "object", additionalProperties: false, required: ["nextDate", "lastQuarter"],
      properties: { nextDate: nullableString, lastQuarter: { type: ["string", "null"], description: "One-line recap of the latest reported quarter vs expectations" } },
    },
    sources: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["title", "url", "date"], properties: { title: { type: "string" }, url: { type: "string" }, date: nullableString } },
    },
  },
} as const;

export const portfolioResultSchema = {
  $id: "pulsewatch.portfolio-analysis.v3",
  type: "object",
  additionalProperties: false,
  required: ["asOf", "summary", "healthScore", "riskLevel", "diversification", "concentrationWarnings", "themes", "actions", "cashPlan", "risks", "opportunities"],
  properties: {
    asOf: { type: "string" },
    summary: { type: "string", description: "3-6 sentence overview of the whole portfolio" },
    healthScore: { type: "integer", description: "0-100 overall portfolio health (diversification, quality, valuation, risk)" },
    riskLevel: { type: "string", enum: ["low", "moderate", "elevated", "high"] },
    diversification: { type: "string", description: "Sector / factor / single-name concentration assessment" },
    concentrationWarnings: { type: "array", items: { type: "string" } },
    themes: { type: "array", items: { type: "string" } },
    actions: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["symbol", "action", "priority", "rationale", "amountUsd", "moves"],
        properties: {
          symbol: { type: "string" }, action: { type: "string", enum: ACTIONS }, priority: { type: "string", enum: ["high", "medium", "low"] }, rationale: { type: "string" },
          amountUsd: nullableNumber, moves,
        },
      },
    },
    cashPlan: { type: "string", description: "What to do with the available cash (deploy into which symbols and how much, or keep as a reserve) and the resulting cash level" },
    risks: { type: "array", items: { type: "string" } },
    opportunities: { type: "array", items: { type: "string" }, description: "Watchlist names that look most attractive right now and why" },
  },
} as const;

export const submissionSchema = {
  $id: "pulsewatch.submission.v3",
  description: "POST /api/agent/jobs/{id}/results — send any subset; call as many times as you like.",
  type: "object",
  properties: {
    agent: { type: "string", description: "Free-form agent/model name, stored with the analysis" },
    results: { type: "array", items: symbolResultSchema },
    portfolio: portfolioResultSchema,
  },
};
