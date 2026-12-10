import fs from "node:fs";
/**
 * Agent API — everything under /api/agent requires `Authorization: Bearer <agent token>`.
 * See docs/AGENT_API.md for the protocol.
 */
import type { FastifyInstance, FastifyRequest } from "fastify";
import { getSetting, setSetting } from "../db.ts";
import { quotes } from "../market/engine.ts";
import { buildState } from "../state.ts";
import { buildPromptBundle, PROMPT_VERSION } from "../ai/prompt.ts";
import { portfolioResultSchema, submissionSchema, symbolResultSchema } from "../ai/schema.ts";
import {
  claimJob, finishJob, getJob, jobView, maybeAutoComplete, nextPendingJob, storePortfolioAnalysis, storeSymbolAnalysis, touchJob,
  validatePortfolioResult, validateSymbolResult,
} from "../ai/jobs.ts";
import { bus } from "../market/engine.ts";

function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

function agentName(request: FastifyRequest) {
  const fromHeader = request.headers["x-agent-name"];
  const fromBody = (request.body as { agent?: string } | undefined)?.agent;
  return String(fromHeader || fromBody || "agent").slice(0, 80);
}

function seen(request: FastifyRequest) {
  setSetting("agent.lastSeen", String(Date.now()));
  // Only an explicit name updates "online as …": the agent's own curl calls inside a job usually send none and would
  // otherwise replace the watcher's configured name with the generic "agent".
  const explicit = request.headers["x-agent-name"] || (request.body as { agent?: string } | undefined)?.agent;
  if (explicit) setSetting("agent.lastName", String(explicit).slice(0, 80));
}

function jobOr404(id: string) {
  const row = getJob(Number(id));
  if (!row) throw httpError(404, "Job not found");
  return row;
}

function bundleFor(jobId: number) {
  const row = getJob(jobId)!;
  const view = jobView(row);
  const remaining = view.symbols.filter(symbol => !view.progress.completedSymbols.includes(symbol));
  const state = buildState();
  const bundle = buildPromptBundle(state, remaining.length ? remaining : view.symbols, jobId, view.progress.portfolioRequired);
  return { job: view, ...bundle };
}

export async function agentRoutes(app: FastifyInstance) {
  app.get("/api/agent", async () => ({
    name: "PulseWatch agent API", promptVersion: PROMPT_VERSION,
    endpoints: {
      "GET  /api/agent/jobs/next": "Peek the oldest pending job (204 if none). Does not claim.",
      "POST /api/agent/poll": "Claim the next pending job AND return its prompt bundle in one call (204 if none).",
      "POST /api/agent/jobs/{id}/claim": "Claim a pending job (409 if someone else has it).",
      "GET  /api/agent/jobs/{id}/prompt": "Prompt bundle for the symbols still missing (+ portfolio prompt).",
      "POST /api/agent/jobs/{id}/results": "Submit {results:[...]} and/or {portfolio:{...}}; repeatable.",
      "POST /api/agent/jobs/{id}/complete": "Mark done (also happens automatically when everything is in).",
      "POST /api/agent/jobs/{id}/fail": "Give up with {error}.",
      "POST /api/agent/heartbeat": "Keep a long-running claim alive.",
      "POST /api/agent/analyses": "Push an unsolicited analysis (no job).",
      "GET  /api/agent/schema": "JSON Schemas for results.",
      "GET  /api/agent/portfolio": "Current portfolio/watchlist state (read-only).",
    },
  }));

  app.get("/api/agent/schema", async () => ({ promptVersion: PROMPT_VERSION, symbol: symbolResultSchema, portfolio: portfolioResultSchema, submission: submissionSchema }));

  app.get("/api/agent/portfolio", async request => {
    seen(request);
    const state = buildState();
    return {
      summary: state.summary, clock: state.clock,
      items: state.items.map(item => ({ symbol: item.symbol, name: item.name, exchange: item.exchange, sector: item.sector, quote: item.quote, position: item.position, analysis: item.analysis, technicals: { ...item.technicals, sparkline: undefined } })),
    };
  });

  app.get("/api/agent/jobs/next", async (request, reply) => {
    seen(request);
    const row = nextPendingJob();
    if (!row) return reply.code(204).send();
    return jobView(row);
  });

  app.post("/api/agent/poll", async (request, reply) => {
    seen(request);
    const row = nextPendingJob();
    if (!row) return reply.code(204).send();
    claimJob(row.id, agentName(request));
    return bundleFor(row.id);
  });

  app.post("/api/agent/jobs/:id/claim", async request => {
    seen(request);
    const row = jobOr404((request.params as { id: string }).id);
    try { return claimJob(row.id, agentName(request)); }
    catch (error) { throw httpError((error as { statusCode?: number }).statusCode || 409, (error as Error).message); }
  });

  app.get("/api/agent/jobs/:id", async request => jobView(jobOr404((request.params as { id: string }).id)));

  /**
   * Driver prompt for agent CLIs started by agent/pw_watch.py (job-specific). {{URL}} and {{CURL_TLS}} are left for the
   * watcher to fill in, because only it knows how the agent host reaches PulseWatch.
   */
  app.get("/api/agent/jobs/:id/driver-prompt", async (request, reply) => {
    seen(request);
    const view = jobView(jobOr404((request.params as { id: string }).id));
    const left = view.symbols.filter(symbol => !view.progress.completedSymbols.includes(symbol));
    const text = fs.readFileSync(new URL("../ai/driver-prompt.md", import.meta.url), "utf8")
      .replaceAll("{{JOB_ID}}", String(view.id)).replaceAll("{{COUNT}}", String(left.length))
      .replaceAll("{{SYMBOLS}}", left.join(", ") || "(none, only the portfolio review)")
      .replaceAll("{{PORTFOLIO}}", view.progress.portfolioRequired && !view.progress.portfolioDone ? "yes" : "no");
    reply.header("Content-Type", "text/markdown; charset=utf-8");
    return text;
  });

  /** The watcher script itself, so an agent host needs nothing from the repo (download once with the agent token). */
  app.get("/api/agent/watcher.py", async (_request, reply) => {
    const file = new URL("../../agent/pw_watch.py", import.meta.url);
    if (!fs.existsSync(file)) throw httpError(404, "Watcher script not bundled in this build");
    reply.header("Content-Type", "text/x-python; charset=utf-8").header("Content-Disposition", 'attachment; filename="pw_watch.py"');
    return fs.readFileSync(file, "utf8");
  });

  app.get("/api/agent/jobs/:id/prompt", async request => {
    seen(request);
    const row = jobOr404((request.params as { id: string }).id);
    const format = (request.query as { format?: string }).format;
    const bundle = bundleFor(row.id);
    if (format === "text") return bundle.combined;
    return bundle;
  });

  app.post("/api/agent/jobs/:id/results", async request => {
    seen(request);
    const row = jobOr404((request.params as { id: string }).id);
    if (!["in_progress", "pending"].includes(row.status)) throw httpError(409, `Job is ${row.status}`);
    if (row.status === "pending") claimJob(row.id, agentName(request));
    const body = (request.body || {}) as { results?: unknown[]; portfolio?: unknown; model?: string; agent?: string } & Record<string, unknown>;
    // Who: the agent that claimed the job (the watcher claims with the name configured in Settings); the agent's own
    // curl calls usually carry no name. What: the model id the agent reports in "model", if any.
    const fresh = getJob(row.id)!;
    const agent = (fresh.agent || agentName(request)).slice(0, 120);
    const model = typeof body.model === "string" && body.model.trim() ? body.model.trim().slice(0, 120) : null;
    const allowed = new Set(JSON.parse(row.symbols_json) as string[]);
    const incoming = Array.isArray(body.results) ? body.results : body.symbol ? [body] : [];
    const accepted: string[] = []; const errors: string[] = [];
    for (const raw of incoming) {
      try {
        const result = validateSymbolResult(raw, allowed);
        storeSymbolAnalysis(result, { jobId: row.id, model, agent, priceAt: quotes.get(result.symbol)?.price ?? null });
        accepted.push(result.symbol);
      } catch (error) { errors.push((error as Error).message); }
    }
    let portfolioAccepted = false;
    if (body.portfolio) {
      try { storePortfolioAnalysis(validatePortfolioResult(body.portfolio), { jobId: row.id, model, agent }); portfolioAccepted = true; }
      catch (error) { errors.push((error as Error).message); }
    }
    if (!accepted.length && !portfolioAccepted && !errors.length) throw httpError(400, "Body must contain `results` (array) and/or `portfolio` (object).");
    touchJob(row.id);
    maybeAutoComplete(row.id);
    bus.emit("analysis", { jobId: row.id, symbols: accepted });
    const view = jobView(getJob(row.id)!);
    return { accepted, portfolioAccepted, errors, job: view, remaining: view.symbols.filter(symbol => !view.progress.completedSymbols.includes(symbol)) };
  });

  app.post("/api/agent/jobs/:id/complete", async request => {
    seen(request);
    const row = jobOr404((request.params as { id: string }).id);
    finishJob(row.id, "completed");
    return jobView(getJob(row.id)!);
  });

  app.post("/api/agent/jobs/:id/fail", async request => {
    seen(request);
    const row = jobOr404((request.params as { id: string }).id);
    finishJob(row.id, "failed", String((request.body as { error?: string } | undefined)?.error || "Agent reported failure"));
    return jobView(getJob(row.id)!);
  });

  app.post("/api/agent/heartbeat", async request => {
    seen(request);
    const id = Number((request.body as { jobId?: number } | undefined)?.jobId);
    if (id && getJob(id)?.status === "in_progress") touchJob(id);
    return { ok: true, serverTime: new Date().toISOString(), lastSeen: Number(getSetting("agent.lastSeen")) };
  });

  app.post("/api/agent/analyses", async request => {
    seen(request);
    const body = (request.body || {}) as { results?: unknown[]; portfolio?: unknown; model?: string };
    const model = typeof body.model === "string" && body.model.trim() ? body.model.trim().slice(0, 120) : null;
    const agent = agentName(request);
    const accepted: string[] = []; const errors: string[] = [];
    for (const raw of body.results || []) {
      try { const result = validateSymbolResult(raw); storeSymbolAnalysis(result, { jobId: null, model, agent, priceAt: quotes.get(result.symbol)?.price ?? null }); accepted.push(result.symbol); }
      catch (error) { errors.push((error as Error).message); }
    }
    if (body.portfolio) {
      try { storePortfolioAnalysis(validatePortfolioResult(body.portfolio), { jobId: null, model, agent }); accepted.push("portfolio"); }
      catch (error) { errors.push((error as Error).message); }
    }
    bus.emit("analysis", { symbols: accepted });
    return { accepted, errors };
  });
}
