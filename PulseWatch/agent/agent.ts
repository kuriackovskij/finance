/**
 * PulseWatch reference AInalyze agent.
 *
 * Polls PulseWatch for analysis jobs, researches each symbol separately with Claude + web search,
 * posts each result back as soon as it is ready, then runs the portfolio-level review.
 *
 *   PULSEWATCH_URL      https://pulsewatch:8443 (or https://<lan-ip>:8443)
 *   PULSEWATCH_TOKEN    agent token from PulseWatch → Settings → AI agent
 *   ANTHROPIC_API_KEY   (or `ant auth login` on a workstation)
 *   NODE_EXTRA_CA_CERTS path to PulseWatch's cert.pem (download from https://<host>:8443/cert.pem)
 *   AGENT_MODEL         default claude-opus-5-5
 *   AGENT_EFFORT        low | medium | high (default) | xhigh | max
 *   AGENT_CONCURRENCY   symbols researched in parallel (default 3)
 *   AGENT_POLL_SECONDS  how often to check for work (default 60)
 *
 * Run: node agent.ts          (loop)      node agent.ts --once   (process at most one job, then exit)
 */
import Anthropic from "@anthropic-ai/sdk";

const BASE = (process.env.PULSEWATCH_URL || "https://localhost:8443").replace(/\/$/, "");
const TOKEN = process.env.PULSEWATCH_TOKEN || process.env.PW_AGENT_TOKEN || "";
const MODEL = process.env.AGENT_MODEL || "claude-opus-5-5";
const EFFORT = (process.env.AGENT_EFFORT || "high") as "low" | "medium" | "high" | "xhigh" | "max";
const CONCURRENCY = Math.max(1, Number(process.env.AGENT_CONCURRENCY) || 3);
const POLL_SECONDS = Math.max(15, Number(process.env.AGENT_POLL_SECONDS) || 60);
const AGENT_NAME = process.env.AGENT_NAME || `pulsewatch-agent/${MODEL}`;
const ONCE = process.argv.includes("--once");

if (!TOKEN) { console.error("PULSEWATCH_TOKEN is required (PulseWatch → Settings → AI agent)."); process.exit(1); }

const client = new Anthropic();
const BETAS: Anthropic.Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01"];

type PromptBundle = {
  job: { id: number; symbols: string[]; progress: { completedSymbols: string[]; portfolioRequired: boolean; portfolioDone: boolean } };
  system: string;
  symbols: Array<{ symbol: string; prompt: string }>;
  portfolio: { system: string; prompt: string; schema: Record<string, unknown> } | null;
  schemas: { symbol: Record<string, unknown>; portfolio: Record<string, unknown> };
};

const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args);

async function pw<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; data: T }> {
  const response = await fetch(`${BASE}${path}`, {
    method: init.method || "GET",
    headers: { Authorization: `Bearer ${TOKEN}`, "X-Agent-Name": AGENT_NAME, ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}) },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) as T : (undefined as T);
  if (!response.ok) throw new Error(`PulseWatch ${path} → ${response.status}: ${text.slice(0, 300)}`);
  return { status: response.status, data };
}

/** Structured outputs accept JSON Schema; turn `type: [x, "null"]` into anyOf and drop $id for maximum compatibility. */
function toOutputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toOutputSchema);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === "$id") continue;
    out[key] = toOutputSchema(value);
  }
  if (Array.isArray(out.type)) {
    const types = out.type as string[];
    delete out.type;
    const { description, ...rest } = out;
    return { ...(description ? { description } : {}), anyOf: types.map(type => ({ ...rest, type })) };
  }
  return out;
}

function textOf(content: Anthropic.Beta.BetaContentBlock[]) {
  return content.filter((block): block is Anthropic.Beta.BetaTextBlock => block.type === "text").map(block => block.text).join("\n").trim();
}

function extractJson(text: string): Record<string, unknown> | null {
  const cleaned = text.replace(/```(?:json)?/g, "");
  const start = cleaned.indexOf("{"); const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(cleaned.slice(start, end + 1)); } catch { return null; }
}

/** Step 1 — research with live web search/fetch. Handles pause_turn continuation and refusals. */
async function research(system: string, prompt: string) {
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: prompt }];
  let container: string | undefined;
  for (let turn = 0; turn < 8; turn += 1) {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      system,
      thinking: { type: "adaptive" },
      output_config: { effort: EFFORT },
      betas: BETAS,
      fallbacks: "default",
      tools: [
        { type: "web_search_20260318", name: "web_search", max_uses: 8 },
        { type: "web_fetch_20260318", name: "web_fetch", max_uses: 6 },
      ],
      messages,
      ...(container ? { container } : {}),
    });
    const message = await stream.finalMessage();
    if (message.container?.id) container = message.container.id;
    if (message.stop_reason === "refusal") throw new Error(`model declined (${message.stop_details?.category ?? "unknown"})`);
    messages.push({ role: "assistant", content: message.content });
    if (message.stop_reason === "pause_turn") continue;
    if (message.stop_reason === "max_tokens") throw new Error("hit max_tokens");
    return textOf(message.content);
  }
  throw new Error("too many pause_turn continuations");
}

/** Step 2 (fallback) — convert free text into schema-valid JSON with structured outputs (no tools). */
async function structure(schema: Record<string, unknown>, instruction: string, text: string) {
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: BETAS,
    fallbacks: "default",
    output_config: { effort: "low", format: { type: "json_schema", schema: toOutputSchema(schema) as Record<string, unknown> } },
    messages: [{ role: "user", content: `${instruction}\n\nUse only facts present in the text. Use null where a value is missing.\n\n<research>\n${text}\n</research>` }],
  });
  if (response.stop_reason === "refusal") throw new Error("model declined while structuring");
  const parsed = extractJson(textOf(response.content));
  if (!parsed) throw new Error("structured output did not parse");
  return parsed;
}

function looksValid(result: Record<string, unknown> | null, symbol: string) {
  return Boolean(result && String(result.symbol || "").toUpperCase() === symbol && typeof result.fairValue === "number" && result.rating && result.summary);
}

async function analyseSymbol(bundle: PromptBundle, entry: { symbol: string; prompt: string }) {
  const started = Date.now();
  const text = await research(bundle.system, entry.prompt);
  let result = extractJson(text);
  if (!looksValid(result, entry.symbol)) {
    log(`  ${entry.symbol}: reformatting research into the schema`);
    result = await structure(bundle.schemas.symbol, `Convert this equity research on ${entry.symbol} into the required JSON object (symbol "${entry.symbol}").`, text);
  }
  const { data } = await pw<{ accepted: string[]; errors: string[] }>(`/api/agent/jobs/${bundle.job.id}/results`, { method: "POST", body: { model: MODEL, results: [result] } });
  if (data.errors.length) throw new Error(data.errors.join("; "));
  log(`  ✓ ${entry.symbol} (${Math.round((Date.now() - started) / 1000)} s)`);
}

async function analysePortfolio(jobId: number) {
  const { data: bundle } = await pw<PromptBundle>(`/api/agent/jobs/${jobId}/prompt`); // refreshed: now contains this job's results
  if (!bundle.portfolio) return;
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 32000,
    system: bundle.portfolio.system,
    thinking: { type: "adaptive" },
    betas: BETAS,
    fallbacks: "default",
    output_config: { effort: EFFORT, format: { type: "json_schema", schema: toOutputSchema(bundle.portfolio.schema) as Record<string, unknown> } },
    messages: [{ role: "user", content: bundle.portfolio.prompt }],
  });
  if (response.stop_reason === "refusal") throw new Error("model declined the portfolio review");
  const portfolio = extractJson(textOf(response.content));
  if (!portfolio) throw new Error("portfolio review did not parse");
  const { data } = await pw<{ errors: string[] }>(`/api/agent/jobs/${jobId}/results`, { method: "POST", body: { model: MODEL, portfolio } });
  if (data.errors.length) throw new Error(data.errors.join("; "));
  log("  ✓ portfolio review");
}

async function runJob(bundle: PromptBundle) {
  const jobId = bundle.job.id;
  log(`Job #${jobId}: ${bundle.symbols.length} symbol(s) to research${bundle.portfolio ? " + portfolio review" : ""}`);
  const heartbeat = setInterval(() => { void pw("/api/agent/heartbeat", { method: "POST", body: { jobId } }).catch(() => undefined); }, 120_000);
  const failures: string[] = [];
  const skipped: string[] = [];
  try {
    const queue = [...bundle.symbols];
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      for (let entry = queue.shift(); entry; entry = queue.shift()) {
        // The user can remove symbols from the AI queue (or cancel the job) while we work — re-check before spending tokens
        const current = await pw<{ status: string; symbols: string[] }>(`/api/agent/jobs/${jobId}`).then(r => r.data).catch(() => null);
        if (current && current.status !== "in_progress") { log(`  job #${jobId} is ${current.status} — stopping`); queue.length = 0; skipped.push(entry.symbol); break; }
        if (current && !current.symbols.includes(entry.symbol)) { log(`  – ${entry.symbol} removed from the queue, skipping`); skipped.push(entry.symbol); continue; }
        try { await analyseSymbol(bundle, entry); }
        catch (error) { failures.push(`${entry.symbol}: ${(error as Error).message}`); log(`  ✗ ${entry.symbol}: ${(error as Error).message}`); }
      }
    }));
    const after = await pw<{ status: string }>(`/api/agent/jobs/${jobId}`).then(r => r.data).catch(() => null);
    if (after && after.status !== "in_progress") { log(`Job #${jobId} ended as ${after.status}`); return; }
    if (bundle.portfolio) {
      try { await analysePortfolio(jobId); } catch (error) { failures.push(`portfolio: ${(error as Error).message}`); log(`  ✗ portfolio: ${(error as Error).message}`); }
    }
    if (failures.length && failures.length === bundle.symbols.length - skipped.length + (bundle.portfolio ? 1 : 0)) await pw(`/api/agent/jobs/${jobId}/fail`, { method: "POST", body: { error: failures.join(" | ").slice(0, 1800) } });
    else await pw(`/api/agent/jobs/${jobId}/complete`, { method: "POST" });
    log(`Job #${jobId} done${failures.length ? ` with ${failures.length} failure(s)` : ""}`);
  } finally {
    clearInterval(heartbeat);
  }
}

async function main() {
  log(`PulseWatch agent → ${BASE} · model ${MODEL} · effort ${EFFORT} · concurrency ${CONCURRENCY}`);
  for (;;) {
    try {
      const { status, data } = await pw<PromptBundle>("/api/agent/poll", { method: "POST" });
      if (status === 200 && data) { await runJob(data); continue; } // immediately look for the next job
    } catch (error) {
      log(`poll failed: ${(error as Error).message}`);
    }
    if (ONCE) return;
    await new Promise(resolve => setTimeout(resolve, POLL_SECONDS * 1000));
  }
}

await main();
