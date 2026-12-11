/**
 * AInalyze job lifecycle:  pending → in_progress (claimed by an agent) → completed | failed | cancelled.
 * Results arrive incrementally (per symbol) and are stored as immutable rows in `analyses` (full history kept).
 */
import { config } from "../config.ts";
import { db } from "../db.ts";
import { bus } from "../market/engine.ts";
import { ACTIONS, RATINGS } from "./schema.ts";
import { PROMPT_VERSION } from "./prompt.ts";

export type JobRow = {
  id: number; scope: "all" | "selected"; symbols_json: string; status: string; note: string; agent: string | null; error: string | null;
  prompt_version: string; created_at: number; claimed_at: number | null; activity_at: number | null; completed_at: number | null;
};

type Zone = { low: number; high: number };
export type Zones = { strongBuy?: Zone; buy?: Zone; hold?: Zone; profitTake?: Zone; sellReduce?: Zone };

export type Move = { from: string; to: string; amountUsd: number };
export type PositionAction = { action: string; rationale: string; amountUsd?: number | null; shares?: number | null; moves?: Move[] };

export type AnalysisView = {
  id: number; symbol: string | null; kind: string; source: string; model: string | null; agent: string | null; rating: string | null; conviction: number | null;
  fairValue: number | null; priceAt: number | null; summary: string; createdAt: number; jobId: number | null;
  zones?: Zones; idealBuy?: number; idealSell?: number; positionAction?: PositionAction;
  sector?: string; industry?: string; payload: Record<string, unknown>;
};

// ───────────────────────────── validation ─────────────────────────────

const str = (value: unknown, max = 4000) => (typeof value === "string" ? value.trim().slice(0, max) : "");
const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : null);
/** [{from, to, amountUsd}] with tickers upper-cased and "CASH" for brokerage cash; invalid entries dropped. */
function parseMoves(value: unknown): Move[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 12).flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const m = item as Record<string, unknown>;
    const ticker = (v: unknown) => { const t = str(v, 16).toUpperCase().replace(/^\$/, ""); return /^(CASH|BROKERAGE CASH|CASH BALANCE)$/.test(t) ? "CASH" : t; };
    const from = ticker(m.from); const to = ticker(m.to); const amount = num(m.amountUsd);
    return from && to && from !== to && amount !== null && amount > 0 ? [{ from, to, amountUsd: Math.round(amount * 100) / 100 }] : [];
  });
}

const strList = (value: unknown, limit = 12, max = 600) => (Array.isArray(value) ? value.map(item => str(item, max)).filter(Boolean).slice(0, limit) : []);

function cleanZone(value: unknown): Zone | undefined {
  if (!value || typeof value !== "object") return undefined;
  const low = num((value as Zone).low); const high = num((value as Zone).high);
  if (low === null || high === null || low <= 0 || high <= 0) return undefined;
  return low <= high ? { low, high } : { low: high, high: low };
}

/** Legacy PulseWatch bands (percent of fair value) used when the agent omits zones. */
export function mechanicalZones(fairValue: number) {
  const at = (pct: number) => Math.round(fairValue * pct) / 100;
  return {
    zones: { strongBuy: { low: at(70), high: at(80) }, buy: { low: at(80), high: at(95) }, hold: { low: at(95), high: at(105) }, profitTake: { low: at(105), high: at(115) }, sellReduce: { low: at(115), high: at(130) } },
    idealBuy: at(75), maxWorthPaying: at(95), idealSell: at(122),
  };
}

function cleanSources(value: unknown) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 20).flatMap(item => {
    if (!item || typeof item !== "object") return [];
    const source = item as { title?: unknown; url?: unknown; date?: unknown };
    try {
      const url = new URL(str(source.url, 1000));
      if (!["https:", "http:"].includes(url.protocol)) return [];
      return [{ title: str(source.title, 200) || url.hostname, url: url.toString(), date: str(source.date, 40) || null }];
    } catch { return []; }
  });
}

export function validateSymbolResult(raw: unknown, allowed?: Set<string>) {
  if (!raw || typeof raw !== "object") throw new Error("result must be an object");
  const input = raw as Record<string, unknown>;
  const symbol = str(input.symbol, 12).toUpperCase();
  if (!/^[A-Z][A-Z0-9.-]{0,9}$/.test(symbol)) throw new Error(`invalid symbol "${symbol}"`);
  if (allowed && !allowed.has(symbol)) throw new Error(`${symbol} is not part of this job (it may have been removed from the AI queue)`);
  const rating = str(input.rating, 20).toLowerCase().replace(/[\s-]+/g, "_");
  if (!(RATINGS as readonly string[]).includes(rating)) throw new Error(`${symbol}: rating must be one of ${RATINGS.join(", ")}`);
  const fairValue = num(input.fairValue);
  if (fairValue === null || fairValue <= 0) throw new Error(`${symbol}: fairValue must be a positive number`);
  const summary = str(input.summary, 1200);
  if (!summary) throw new Error(`${symbol}: summary is required`);

  const rawZones = (input.zones || {}) as Record<string, unknown>;
  const zones: Zones = {
    strongBuy: cleanZone(rawZones.strongBuy), buy: cleanZone(rawZones.buy), hold: cleanZone(rawZones.hold),
    profitTake: cleanZone(rawZones.profitTake), sellReduce: cleanZone(rawZones.sellReduce),
  };
  const fallback = mechanicalZones(fairValue);
  const complete = Object.values(zones).every(Boolean);
  const action = (input.positionAction || {}) as { action?: unknown; rationale?: unknown; amountUsd?: unknown; shares?: unknown; moves?: unknown };
  const consensus = (input.analystConsensus || {}) as Record<string, unknown>;
  const earnings = (input.earnings || {}) as Record<string, unknown>;
  const conviction = num(input.conviction);
  return {
    symbol,
    asOf: str(input.asOf, 32) || new Date().toISOString().slice(0, 10),
    rating,
    conviction: conviction === null ? null : Math.max(0, Math.min(100, Math.round(conviction))),
    horizon: str(input.horizon, 60) || "12 months",
    fairValue,
    analystConsensus: {
      mean: num(consensus.mean), low: num(consensus.low), high: num(consensus.high), analysts: num(consensus.analysts),
      source: str(consensus.source, 200) || null, date: str(consensus.date, 40) || null,
    },
    zones: complete ? zones : fallback.zones,
    zonesDerived: !complete,
    idealBuy: num(input.idealBuy) ?? fallback.idealBuy,
    idealSell: num(input.idealSell) ?? fallback.idealSell,
    maxWorthPaying: num(input.maxWorthPaying) ?? fallback.maxWorthPaying,
    sector: str(input.sector, 80), industry: str(input.industry, 120),
    summary, thesis: str(input.thesis, 6000),
    bullCase: strList(input.bullCase), bearCase: strList(input.bearCase), risks: strList(input.risks),
    catalysts: Array.isArray(input.catalysts) ? input.catalysts.slice(0, 12).flatMap(item => {
      if (typeof item === "string") return [{ event: str(item, 400), date: null }];
      if (item && typeof item === "object") { const c = item as Record<string, unknown>; const event = str(c.event, 400); return event ? [{ event, date: str(c.date, 40) || null }] : []; }
      return [];
    }) : [],
    positionAction: {
      action: (ACTIONS as readonly string[]).includes(str(action.action, 10).toLowerCase()) ? str(action.action, 10).toLowerCase() : "watch",
      rationale: str(action.rationale, 1200),
      amountUsd: num(action.amountUsd) !== null && num(action.amountUsd)! > 0 ? Math.round(num(action.amountUsd)! * 100) / 100 : null,
      shares: num(action.shares) !== null && num(action.shares)! > 0 ? num(action.shares) : null,
      moves: parseMoves(action.moves),
    },
    earnings: { nextDate: str(earnings.nextDate, 40) || null, lastQuarter: str(earnings.lastQuarter, 600) || null },
    sources: cleanSources(input.sources),
  };
}

export function validatePortfolioResult(raw: unknown) {
  if (!raw || typeof raw !== "object") throw new Error("portfolio must be an object");
  const input = raw as Record<string, unknown>;
  const summary = str(input.summary, 3000);
  if (!summary) throw new Error("portfolio.summary is required");
  const health = num(input.healthScore);
  const risk = str(input.riskLevel, 20).toLowerCase();
  return {
    asOf: str(input.asOf, 32) || new Date().toISOString().slice(0, 10),
    summary,
    healthScore: health === null ? null : Math.max(0, Math.min(100, Math.round(health))),
    riskLevel: ["low", "moderate", "elevated", "high"].includes(risk) ? risk : "moderate",
    diversification: str(input.diversification, 2000),
    concentrationWarnings: strList(input.concentrationWarnings),
    themes: strList(input.themes),
    cashPlan: str(input.cashPlan, 1500),
    risks: strList(input.risks),
    opportunities: strList(input.opportunities),
    actions: Array.isArray(input.actions) ? input.actions.slice(0, 30).flatMap(item => {
      if (!item || typeof item !== "object") return [];
      const a = item as Record<string, unknown>;
      const symbol = str(a.symbol, 12).toUpperCase();
      if (!symbol) return [];
      const priority = str(a.priority, 10).toLowerCase();
      const amount = num(a.amountUsd);
      return [{ symbol, action: str(a.action, 10).toLowerCase() || "watch", priority: ["high", "medium", "low"].includes(priority) ? priority : "medium", rationale: str(a.rationale, 1000), amountUsd: amount !== null && amount > 0 ? amount : null, moves: parseMoves(a.moves) }];
    }) : [],
  };
}

// ───────────────────────────── storage ─────────────────────────────

type AnalysisRow = { id: number; job_id: number | null; kind: string; symbol: string | null; source: string; model: string | null; agent: string | null; rating: string | null; conviction: number | null; fair_value: number | null; price_at: number | null; summary: string; payload_json: string; created_at: number };

function toView(row: AnalysisRow): AnalysisView {
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  return {
    id: row.id, symbol: row.symbol, kind: row.kind, source: row.source, model: row.model, agent: row.agent, rating: row.rating, conviction: row.conviction,
    fairValue: row.fair_value, priceAt: row.price_at, summary: row.summary, createdAt: row.created_at, jobId: row.job_id,
    zones: payload.zones as Zones | undefined, idealBuy: payload.idealBuy as number | undefined, idealSell: payload.idealSell as number | undefined,
    positionAction: payload.positionAction as AnalysisView["positionAction"], sector: payload.sector as string | undefined, industry: payload.industry as string | undefined,
    payload,
  };
}

export function storeSymbolAnalysis(result: ReturnType<typeof validateSymbolResult>, opts: { jobId: number | null; model: string | null; agent?: string | null; source?: string; priceAt?: number | null; createdAt?: number }) {
  const info = db.prepare(`INSERT INTO analyses(job_id, kind, symbol, source, model, agent, rating, conviction, fair_value, price_at, summary, payload_json, created_at)
    VALUES(?, 'symbol', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    opts.jobId, result.symbol, opts.source || "agent", opts.model, opts.agent ?? null, result.rating, result.conviction, result.fairValue, opts.priceAt ?? null,
    result.summary, JSON.stringify(result), opts.createdAt ?? Date.now(),
  );
  return Number(info.lastInsertRowid);
}

export function storePortfolioAnalysis(result: ReturnType<typeof validatePortfolioResult>, opts: { jobId: number | null; model: string | null; agent?: string | null }) {
  const info = db.prepare(`INSERT INTO analyses(job_id, kind, symbol, source, model, agent, rating, conviction, summary, payload_json, created_at)
    VALUES(?, 'portfolio', NULL, 'agent', ?, ?, ?, ?, ?, ?, ?)`).run(opts.jobId, opts.model, opts.agent ?? null, result.riskLevel, result.healthScore, result.summary, JSON.stringify(result), Date.now());
  return Number(info.lastInsertRowid);
}

export function latestAnalyses() {
  const rows = db.prepare(`SELECT a.* FROM analyses a JOIN (SELECT COALESCE(symbol, '__portfolio__') AS k, MAX(id) AS id FROM analyses GROUP BY k) l ON l.id = a.id`).all() as AnalysisRow[];
  return new Map(rows.map(row => [row.symbol ?? "__portfolio__", toView(row)]));
}

export function analysisHistory(symbol: string | null, limit = 50) {
  const rows = symbol
    ? db.prepare("SELECT * FROM analyses WHERE symbol = ? ORDER BY created_at DESC, id DESC LIMIT ?").all(symbol, limit) as AnalysisRow[]
    : db.prepare("SELECT * FROM analyses WHERE kind = 'portfolio' ORDER BY created_at DESC, id DESC LIMIT ?").all(limit) as AnalysisRow[];
  return rows.map(toView);
}

export function analysesForJob(jobId: number) {
  const rows = db.prepare("SELECT * FROM analyses WHERE job_id = ? AND kind = 'symbol' ORDER BY id").all(jobId) as AnalysisRow[];
  return new Map(rows.map(row => [row.symbol!, JSON.parse(row.payload_json) as Record<string, unknown>]));
}

// ───────────────────────────── jobs ─────────────────────────────

export function jobView(row: JobRow) {
  const symbols = JSON.parse(row.symbols_json) as string[];
  const done = db.prepare("SELECT DISTINCT symbol FROM analyses WHERE job_id = ? AND kind = 'symbol'").all(row.id) as Array<{ symbol: string }>;
  const portfolioDone = Boolean(db.prepare("SELECT 1 FROM analyses WHERE job_id = ? AND kind = 'portfolio' LIMIT 1").get(row.id));
  return {
    id: row.id, scope: row.scope, symbols, status: row.status, note: row.note, agent: row.agent, error: row.error, promptVersion: row.prompt_version,
    createdAt: row.created_at, claimedAt: row.claimed_at, activityAt: row.activity_at, completedAt: row.completed_at,
    progress: { done: done.length, total: symbols.length, completedSymbols: done.map(entry => entry.symbol), portfolioRequired: row.scope === "all", portfolioDone },
  };
}
export type JobView = ReturnType<typeof jobView>;

export function getJob(id: number) {
  return db.prepare("SELECT * FROM analysis_jobs WHERE id = ?").get(id) as JobRow | undefined;
}

export function listJobs(limit = 30) {
  return (db.prepare("SELECT * FROM analysis_jobs ORDER BY id DESC LIMIT ?").all(limit) as JobRow[]).map(jobView);
}

function emitJob(id: number) {
  const row = getJob(id);
  if (row) bus.emit("job", jobView(row));
}

export function createJob(scope: "all" | "selected", symbols: string[], note = "") {
  const unique = [...new Set(symbols)].sort();
  if (!unique.length) throw new Error("No symbols to analyse");
  const existing = db.prepare("SELECT * FROM analysis_jobs WHERE status = 'pending' AND scope = ? AND symbols_json = ?").get(scope, JSON.stringify(unique)) as JobRow | undefined;
  if (existing) return jobView(existing);
  const info = db.prepare("INSERT INTO analysis_jobs(scope, symbols_json, status, note, prompt_version, created_at) VALUES(?, ?, 'pending', ?, ?, ?)")
    .run(scope, JSON.stringify(unique), note.slice(0, 500), PROMPT_VERSION, Date.now());
  const id = Number(info.lastInsertRowid);
  emitJob(id);
  return jobView(getJob(id)!);
}

/** In-progress jobs whose agent went silent are put back in the queue. */
export function requeueExpired() {
  const cutoff = Date.now() - config.jobLeaseMinutes * 60_000;
  const stale = db.prepare("SELECT id FROM analysis_jobs WHERE status = 'in_progress' AND COALESCE(activity_at, claimed_at) < ?").all(cutoff) as Array<{ id: number }>;
  for (const { id } of stale) {
    db.prepare("UPDATE analysis_jobs SET status = 'pending', note = TRIM(note || ' (re-queued after lease expiry)') WHERE id = ?").run(id);
    emitJob(id);
  }
}

export function nextPendingJob() {
  requeueExpired();
  return db.prepare("SELECT * FROM analysis_jobs WHERE status = 'pending' ORDER BY id LIMIT 1").get() as JobRow | undefined;
}

export function claimJob(id: number, agent: string) {
  requeueExpired();
  const now = Date.now();
  const changed = db.prepare("UPDATE analysis_jobs SET status = 'in_progress', agent = ?, claimed_at = ?, activity_at = ? WHERE id = ? AND status = 'pending'").run(agent, now, now, id);
  const row = getJob(id);
  if (!row) throw Object.assign(new Error("Job not found"), { statusCode: 404 });
  if (!Number(changed.changes) && !(row.status === "in_progress" && row.agent === agent)) {
    throw Object.assign(new Error(`Job is ${row.status}${row.agent ? ` (claimed by ${row.agent})` : ""}`), { statusCode: 409 });
  }
  emitJob(id);
  return jobView(row);
}

export function touchJob(id: number) {
  db.prepare("UPDATE analysis_jobs SET activity_at = ? WHERE id = ?").run(Date.now(), id);
}

export function finishJob(id: number, status: "completed" | "failed" | "cancelled", error?: string) {
  db.prepare("UPDATE analysis_jobs SET status = ?, error = ?, completed_at = ? WHERE id = ? AND status IN ('pending','in_progress')").run(status, error?.slice(0, 2000) ?? null, Date.now(), id);
  emitJob(id);
  bus.emit("analysis", { jobId: id });
}

/** Completes the job automatically once every symbol (and, for "all", the portfolio review) is in. */
export function maybeAutoComplete(id: number) {
  const row = getJob(id);
  if (!row || row.status !== "in_progress") return;
  const view = jobView(row);
  if (view.progress.done >= view.progress.total && (!view.progress.portfolioRequired || view.progress.portfolioDone)) finishJob(id, "completed");
  else emitJob(id);
}

/**
 * Removes symbols from an open job (the UI's AI queue). Symbols already researched stay in the job.
 * An emptied job is cancelled; one with nothing left to do is completed.
 */
export function removeSymbolsFromJob(id: number, remove: string[]) {
  const row = getJob(id);
  if (!row) throw Object.assign(new Error("Job not found"), { statusCode: 404 });
  if (!["pending", "in_progress"].includes(row.status)) throw Object.assign(new Error(`Job is already ${row.status}`), { statusCode: 409 });
  const view = jobView(row);
  const done = new Set(view.progress.completedSymbols);
  const drop = new Set(remove.filter(symbol => !done.has(symbol)));
  const next = view.symbols.filter(symbol => !drop.has(symbol));
  if (next.length === view.symbols.length) return view;
  if (!next.length) { finishJob(id, "cancelled", "All symbols removed from the queue"); return jobView(getJob(id)!); }
  db.prepare("UPDATE analysis_jobs SET symbols_json = ?, note = TRIM(note || ?) WHERE id = ?").run(JSON.stringify(next), view.note.includes("edited in queue") ? "" : " (edited in queue)", id);
  const updated = jobView(getJob(id)!);
  const nothingLeft = updated.progress.done >= updated.progress.total && (!updated.progress.portfolioRequired || updated.progress.portfolioDone);
  if (nothingLeft && updated.progress.done > 0) finishJob(id, "completed");
  else emitJob(id);
  return jobView(getJob(id)!);
}
