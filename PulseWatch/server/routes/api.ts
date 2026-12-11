import crypto from "node:crypto";
import type { FastifyInstance, FastifyReply } from "fastify";
import fs from "node:fs";
import { backupDatabase, db, getSetting, setSetting, tx } from "../db.ts";
import { config, paths } from "../config.ts";
import { bus, getClock, refreshNow, syncBars } from "../market/engine.ts";
import { alpacaCredentials, alpacaIntraday, alpacaVerify, yahooIntraday, yahooSearch, tradingViewQuotes } from "../market/providers.ts";
import { sessionOf } from "../market/clock.ts";
import { buildState } from "../state.ts";
import { barsFor, historyStats, portfolioHistory, positionsBySymbol } from "../portfolio.ts";
import { applyImport, previewImport, type ImportMode } from "../importer.ts";
import { buildMspCsv, lastImportedPortfolio } from "../exporter.ts";
import { storageInfo } from "../storage.ts";
import { analysisHistory, createJob, finishJob, getJob, jobView, listJobs, removeSymbolsFromJob } from "../ai/jobs.ts";
import { agentToken, rotateAgentToken } from "../security.ts";
import { importLegacy } from "../legacy.ts";
import { addCashEntry, cashBalance, cashHistory, deleteCashEntry, deleteLotCash, lotCashModes, parseCashMode, syncLotCash } from "../cash.ts";
import {
  AGENTS, DEFAULT_SETUP, agentCommand, buildSetupScript, createLink, linkCommand, normalizeSetup, pasteCommand, readWatcherSource,
  redeemLink, saveSetup, savedSetup, type AgentSetupConfig,
} from "../agentSetup.ts";

const SYMBOL_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;

function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

function cleanSymbol(value: unknown) {
  const symbol = String(value || "").trim().toUpperCase().replace(/-(?=[A-Z]$)/, ".");
  if (!SYMBOL_RE.test(symbol)) throw httpError(400, "Invalid symbol");
  return symbol;
}

const optionalNumber = (value: unknown) => (value === null || value === "" || value === undefined ? null : Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : (() => { throw httpError(400, "Invalid number"); })());

function cutoffFor(range: string) {
  const now = new Date();
  const days: Record<string, number> = { "1M": 31, "3M": 92, "6M": 183, "1Y": 366, "2Y": 731 };
  if (range === "YTD") return `${now.getUTCFullYear()}-01-01`;
  if (days[range]) return new Date(now.getTime() - days[range] * 86400_000).toISOString().slice(0, 10);
  return undefined;
}

const intradayCache = new Map<string, { at: number; data: unknown }>();

/**
 * Addresses another machine (e.g. the AI agent host) can use: names from PW_TLS_HOSTS (they are in the certificate),
 * with the port the browser used, which is the published port and differs from the container port behind Docker.
 */
function remoteAccess(hostHeader: string) {
  const scheme = config.tls ? "https" : "http";
  const [hostName, port = String(config.port)] = hostHeader.replace(/^\[|\]$/g, "").split(/:(?=\d+$)/);
  const names = (process.env.PW_TLS_HOSTS || "").split(",").map(value => value.trim()).filter(Boolean);
  if (!["localhost", "127.0.0.1"].includes(hostName) && !names.includes(hostName)) names.unshift(hostName);
  let fingerprint: string | null = null;
  try { fingerprint = new crypto.X509Certificate(fs.readFileSync(`${paths.certDir}/cert.pem`)).fingerprint256; } catch { /* TLS off or custom */ }
  return { urls: names.map(name => `${scheme}://${name}:${port}`), certFingerprint: fingerprint, tlsHostsConfigured: names.length > 0 };
}

export async function apiRoutes(app: FastifyInstance) {
  // ───────────── state & live stream ─────────────
  app.get("/api/state", async () => buildState());

  app.get("/api/stream", async (request, reply: FastifyReply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
    const send = (event: string, data: unknown) => raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send("state", buildState());
    let pending: NodeJS.Timeout | null = null;
    const pushState = () => {
      if (pending) return;
      pending = setTimeout(() => { pending = null; try { send("state", buildState()); } catch (error) { console.error(error); } }, 250);
    };
    const onAlert = (alert: unknown) => send("alert", alert);
    const onJob = (job: unknown) => { send("job", job); pushState(); };
    bus.on("quotes", pushState); bus.on("bars", pushState); bus.on("analysis", pushState); bus.on("state", pushState);
    bus.on("alert", onAlert); bus.on("job", onJob);
    // Named event (not an SSE comment) so the browser can detect a silent/half-open connection
    const heartbeat = setInterval(() => send("ping", { t: Date.now() }), 20_000);
    const onShutdown = () => { try { raw.end(); } catch { /* already closed */ } };
    bus.on("shutdown", onShutdown);
    request.raw.on("close", () => {
      clearInterval(heartbeat); if (pending) clearTimeout(pending);
      bus.off("quotes", pushState); bus.off("bars", pushState); bus.off("analysis", pushState); bus.off("state", pushState);
      bus.off("alert", onAlert); bus.off("job", onJob); bus.off("shutdown", onShutdown);
    });
  });

  // ───────────── symbols / watchlist ─────────────
  app.get("/api/search", async request => {
    const q = String((request.query as { q?: string }).q || "").trim();
    if (q.length < 1) return [];
    const local = (db.prepare("SELECT symbol, name, exchange FROM symbols WHERE symbol LIKE ? OR name LIKE ? LIMIT 5").all(`${q.toUpperCase()}%`, `%${q}%`) as Array<{ symbol: string; name: string; exchange: string }>)
      .map(row => ({ ...row, type: "tracked", tracked: true }));
    const remote = await yahooSearch(q).catch(() => []);
    const seen = new Set(local.map(row => row.symbol));
    return [...local, ...remote.filter(row => !seen.has(row.symbol)).map(row => ({ ...row, tracked: false }))].slice(0, 10);
  });

  app.post("/api/symbols", async request => {
    const body = request.body as { symbols?: string[]; symbol?: string; name?: string; exchange?: string };
    const list = (body.symbols || [body.symbol]).filter(Boolean).map(cleanSymbol);
    if (!list.length) throw httpError(400, "No symbol given");
    // Resolve names / validate via one batched TradingView call
    const tv = await tradingViewQuotes(list.map(symbol => ({ symbol, exchange: body.exchange || "" }))).catch(() => null);
    const now = Date.now();
    const added: string[] = []; const unverified: string[] = [];
    const insert = db.prepare("INSERT INTO symbols(symbol, name, exchange, source, created_at, updated_at) VALUES(?, ?, ?, 'manual', ?, ?) ON CONFLICT(symbol) DO NOTHING");
    for (const symbol of list) {
      const info = tv?.get(symbol);
      if (tv && !info) unverified.push(symbol); // still added: TV does not cover every listing
      const result = insert.run(symbol, (list.length === 1 && body.name) || info?.description || "", info?.exchange || body.exchange || "", now, now);
      if (Number(result.changes)) added.push(symbol);
    }
    if (added.length) { void refreshNow(); void syncBars(added); }
    return { added, unverified };
  });

  app.patch("/api/symbols/:symbol", async request => {
    const symbol = cleanSymbol((request.params as { symbol: string }).symbol);
    const body = request.body as { alertAbove?: number | null; alertBelow?: number | null; notes?: string; pinned?: boolean; name?: string };
    const row = db.prepare("SELECT symbol FROM symbols WHERE symbol = ?").get(symbol);
    if (!row) throw httpError(404, "Unknown symbol");
    const sets: string[] = []; const values: Array<string | number | null> = [];
    if ("alertAbove" in body) { sets.push("alert_above = ?"); values.push(optionalNumber(body.alertAbove)); }
    if ("alertBelow" in body) { sets.push("alert_below = ?"); values.push(optionalNumber(body.alertBelow)); }
    if (typeof body.notes === "string") { sets.push("notes = ?"); values.push(body.notes.slice(0, 5000)); }
    if (typeof body.pinned === "boolean") { sets.push("pinned = ?"); values.push(body.pinned ? 1 : 0); }
    if (typeof body.name === "string") { sets.push("name = ?"); values.push(body.name.slice(0, 200)); }
    if (sets.length) db.prepare(`UPDATE symbols SET ${sets.join(", ")}, updated_at = ? WHERE symbol = ?`).run(...values, Date.now(), symbol);
    bus.emit("state");
    return { ok: true };
  });

  app.delete("/api/symbols/:symbol", async request => {
    const symbol = cleanSymbol((request.params as { symbol: string }).symbol);
    const lots = db.prepare("SELECT COUNT(*) AS n FROM lots WHERE symbol = ?").get(symbol) as { n: number };
    if (lots.n && (request.query as { force?: string }).force !== "1") throw httpError(409, `${symbol} has ${lots.n} transactions. Delete them first or pass force=1.`);
    db.prepare("DELETE FROM lots WHERE symbol = ?").run(symbol);
    db.prepare("DELETE FROM symbols WHERE symbol = ?").run(symbol);
    bus.emit("state");
    return { ok: true, note: "Analyses and price history are kept." };
  });

  // ───────────── transactions (lots) ─────────────
  app.get("/api/symbols/:symbol/lots", async request => {
    const symbol = cleanSymbol((request.params as { symbol: string }).symbol);
    const rows = db.prepare("SELECT id, symbol, type, shares, price, commission, traded_at, notes, source FROM lots WHERE symbol = ? ORDER BY traded_at DESC, id DESC").all(symbol) as Array<{ id: number; type: string }>;
    const modes = lotCashModes(rows.map(row => row.id));
    return rows.map(row => ({ ...row, cash: row.type === "BUY" && modes.get(row.id) === "none" ? "external" : modes.get(row.id) }));
  });

  const lotInput = (body: Record<string, unknown>) => {
    const type = String(body.type || "BUY").toUpperCase();
    const shares = Number(body.shares); const price = Number(body.price); const commission = Number(body.commission || 0);
    const traded = new Date(String(body.tradedAt || new Date().toISOString()));
    if (!["BUY", "SELL"].includes(type) || !(shares > 0) || !(price >= 0) || !(commission >= 0) || Number.isNaN(traded.getTime())) throw httpError(400, "Invalid transaction");
    return { type, shares, price, commission, traded_at: traded.toISOString(), notes: String(body.notes || "").slice(0, 1000) };
  };

  app.post("/api/symbols/:symbol/lots", async request => {
    const symbol = cleanSymbol((request.params as { symbol: string }).symbol);
    if (!db.prepare("SELECT 1 FROM symbols WHERE symbol = ?").get(symbol)) throw httpError(404, "Add the symbol first");
    const lot = lotInput(request.body as Record<string, unknown>);
    if (lot.type === "SELL") {
      const position = positionsBySymbol().get(symbol);
      if (!position || position.shares + 1e-9 < lot.shares) throw httpError(400, `Cannot sell ${lot.shares}; only ${position?.shares ?? 0} held`);
    }
    // cash: BUY "cash" (default: paid from the brokerage cash) | "external"; SELL "cash" (default: keep proceeds) | "withdraw"
    const mode = parseCashMode((request.body as { cash?: unknown }).cash) ?? "cash";
    const id = tx(() => {
      const info = db.prepare("INSERT INTO lots(symbol, type, shares, price, commission, traded_at, notes, source, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'manual', ?)")
        .run(symbol, lot.type, lot.shares, lot.price, lot.commission, lot.traded_at, lot.notes, Date.now());
      const lotId = Number(info.lastInsertRowid);
      syncLotCash({ id: lotId, symbol, ...lot }, mode);
      return lotId;
    });
    bus.emit("state");
    return { id, cash: cashBalance() };
  });

  /**
   * Replace ALL transactions of a symbol in one atomic step (used by the "Edit transactions" grid).
   * Rows with an `id` belonging to this symbol are updated, rows without one are inserted, missing ones are deleted.
   * Rejected if, in date order, a SELL would exceed the shares held at that moment.
   */
  app.put("/api/symbols/:symbol/lots", async request => {
    const symbol = cleanSymbol((request.params as { symbol: string }).symbol);
    if (!db.prepare("SELECT 1 FROM symbols WHERE symbol = ?").get(symbol)) throw httpError(404, "Unknown symbol");
    const body = request.body as { lots?: Array<Record<string, unknown>> };
    if (!Array.isArray(body.lots)) throw httpError(400, "Body must be { lots: [...] }");
    if (body.lots.length > 2000) throw httpError(400, "Too many transactions");
    const existing = new Set((db.prepare("SELECT id FROM lots WHERE symbol = ?").all(symbol) as Array<{ id: number }>).map(row => row.id));
    const rows = body.lots.map((raw, index) => {
      try {
        const id = raw.id === undefined || raw.id === null ? null : Number(raw.id);
        if (id !== null && !existing.has(id)) throw new Error("unknown transaction id");
        return { id, ...lotInput(raw), cash: parseCashMode(raw.cash) };
      } catch (error) {
        throw httpError(400, `Row ${index + 1}: ${(error as Error).message}`);
      }
    });
    let held = 0;
    for (const row of [...rows].sort((a, b) => a.traded_at.localeCompare(b.traded_at) || (a.type === "BUY" ? -1 : 1))) {
      held += row.type === "BUY" ? row.shares : -row.shares;
      if (held < -1e-9) throw httpError(400, `Sell of ${row.shares} on ${row.traded_at.slice(0, 10)} exceeds the ${+(held + row.shares).toFixed(6)} shares held at that date`);
    }
    const now = Date.now();
    tx(() => {
      const keep = new Set(rows.filter(row => row.id !== null).map(row => row.id));
      const del = db.prepare("DELETE FROM lots WHERE id = ?");
      for (const id of existing) if (!keep.has(id)) { deleteLotCash(id); del.run(id); } // deleting a trade undoes its cash effect
      const update = db.prepare("UPDATE lots SET type = ?, shares = ?, price = ?, commission = ?, traded_at = ?, notes = ? WHERE id = ? AND symbol = ?");
      const insert = db.prepare("INSERT INTO lots(symbol, type, shares, price, commission, traded_at, notes, source, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'manual', ?)");
      for (const row of rows) {
        if (row.id !== null) {
          update.run(row.type, row.shares, row.price, row.commission, row.traded_at, row.notes, row.id, symbol);
          syncLotCash({ ...row, id: row.id, symbol }, row.cash); // keeps the current mode unless a new one was chosen
        } else {
          const lotId = Number(insert.run(symbol, row.type, row.shares, row.price, row.commission, row.traded_at, row.notes, now).lastInsertRowid);
          syncLotCash({ ...row, id: lotId, symbol }, row.cash ?? "cash");
        }
      }
    });
    bus.emit("state");
    const position = positionsBySymbol().get(symbol);
    return { ok: true, transactions: rows.length, shares: position?.shares ?? 0, avgCost: position?.avgCost ?? 0, cash: cashBalance() };
  });

  app.put("/api/lots/:id", async request => {
    const id = Number((request.params as { id: string }).id);
    const lot = lotInput(request.body as Record<string, unknown>);
    const mode = parseCashMode((request.body as { cash?: unknown }).cash);
    tx(() => {
      const row = db.prepare("SELECT symbol FROM lots WHERE id = ?").get(id) as { symbol: string } | undefined;
      if (!row) throw httpError(404, "Transaction not found");
      db.prepare("UPDATE lots SET type = ?, shares = ?, price = ?, commission = ?, traded_at = ?, notes = ? WHERE id = ?")
        .run(lot.type, lot.shares, lot.price, lot.commission, lot.traded_at, lot.notes, id);
      syncLotCash({ id, symbol: row.symbol, ...lot }, mode);
    });
    bus.emit("state");
    return { ok: true };
  });

  app.delete("/api/lots/:id", async request => {
    const id = Number((request.params as { id: string }).id);
    tx(() => { deleteLotCash(id); db.prepare("DELETE FROM lots WHERE id = ?").run(id); });
    bus.emit("state");
    return { ok: true };
  });

  // ───────────── cash in the brokerage account ─────────────
  app.get("/api/cash", async () => ({ balance: cashBalance(), history: cashHistory(300) }));

  /** { kind: "deposit" | "withdrawal", amount > 0, at?, note? }  or  { kind: "set", amount: new balance, note? } */
  app.post("/api/cash", async request => {
    const id = addCashEntry((request.body || {}) as { kind: unknown; amount: unknown; at?: unknown; note?: unknown });
    bus.emit("state");
    return { id, balance: cashBalance() };
  });

  app.delete("/api/cash/:id", async request => {
    deleteCashEntry(Number((request.params as { id: string }).id));
    bus.emit("state");
    return { balance: cashBalance() };
  });

  // ───────────── CSV import / export ─────────────
  app.post("/api/import/preview", async request => {
    const body = request.body as { csv?: string; mode?: ImportMode; keepWatchOnly?: boolean; portfolio?: string };
    if (!body.csv) throw httpError(400, "No CSV content");
    try { return previewImport(body.csv, body.mode === "rebuild" ? "rebuild" : "merge", Boolean(body.keepWatchOnly), body.portfolio || undefined); }
    catch (error) { throw httpError(400, (error as Error).message); }
  });

  app.post("/api/import/apply", async request => {
    const body = request.body as { csv?: string; mode?: ImportMode; keepWatchOnly?: boolean; filename?: string; portfolio?: string };
    if (!body.csv) throw httpError(400, "No CSV content");
    let result;
    try { result = applyImport(body.csv, body.mode === "rebuild" ? "rebuild" : "merge", Boolean(body.keepWatchOnly), body.filename || "upload.csv", body.portfolio || undefined); }
    catch (error) { throw httpError(400, (error as Error).message); }
    void refreshNow(); void syncBars();
    bus.emit("state");
    return result;
  });

  app.get("/api/import/log", async () => (db.prepare("SELECT id, mode, filename, summary_json, created_at FROM import_log ORDER BY id DESC LIMIT 20").all() as Array<{ summary_json: string }>)
    .map(row => ({ ...row, summary: JSON.parse(row.summary_json), summary_json: undefined })));

  /** Same layout as the My Stocks Portfolio (Android) export → can be imported back into MSP. */
  app.get("/api/export/msp.csv", async (request, reply) => {
    const query = request.query as { tz?: string; portfolio?: string; watch?: string; symbols?: string };
    const result = buildMspCsv({
      timeZone: query.tz, portfolio: query.portfolio, includeWatchOnly: query.watch !== "0",
      symbols: query.symbols ? query.symbols.split(",").map(cleanSymbol) : undefined,
    });
    reply.header("Content-Type", "text/csv; charset=utf-8")
      .header("Content-Disposition", `attachment; filename="MSP-Portfolios-${new Date().toISOString().slice(0, 10)}.csv"`)
      .header("X-Export-Summary", `${result.symbols} symbols; ${result.transactions} transactions; ${result.timeZone}`);
    return result.csv;
  });
  app.get("/api/export/msp-info", async () => ({ portfolio: lastImportedPortfolio() }));

  app.get("/api/export/positions.csv", async (_request, reply) => {
    const state = buildState();
    const lines = [["Symbol", "Name", "Shares", "Avg Cost", "Cost Basis", "Price", "Market Value", "Unrealized", "Unrealized %", "Day Change", "Weight %", "AI Rating", "Fair Value"].join(",")];
    for (const item of state.items) {
      const p = item.position;
      lines.push([item.symbol, `"${item.name.replace(/"/g, '""')}"`, p?.shares ?? 0, p?.avgCost?.toFixed(4) ?? "", p?.costBasis?.toFixed(2) ?? "", item.quote?.price ?? "", p?.value?.toFixed(2) ?? "",
        p?.unrealized?.toFixed(2) ?? "", p?.unrealizedPct?.toFixed(2) ?? "", p?.dayChange?.toFixed(2) ?? "", p?.weight?.toFixed(2) ?? "", item.analysis?.rating ?? "", item.analysis?.fairValue ?? ""].join(","));
    }
    reply.header("Content-Type", "text/csv").header("Content-Disposition", `attachment; filename="pulsewatch-positions-${new Date().toISOString().slice(0, 10)}.csv"`);
    return lines.join("\n");
  });

  app.get("/api/export/backup.sqlite", async (_request, reply) => {
    const file = backupDatabase("download");
    reply.header("Content-Type", "application/x-sqlite3").header("Content-Disposition", `attachment; filename="${file.split("/").pop()}"`);
    return reply.send(fs.createReadStream(file));
  });

  // ───────────── history & analytics ─────────────
  app.get("/api/history/:symbol", async request => {
    const symbol = cleanSymbol((request.params as { symbol: string }).symbol);
    const { range = "1D", ext = "1" } = request.query as { range?: string; ext?: string };
    if (range === "1D" || range === "5D") {
      const key = `${symbol}:${range}`;
      const cached = intradayCache.get(key);
      let points = cached && Date.now() - cached.at < 60_000 ? cached.data as Array<{ time: number; o: number; h: number; l: number; c: number; v: number }> : null;
      if (!points) {
        const start = new Date(Date.now() - (range === "1D" ? 4 : 8) * 86400_000).toISOString();
        points = await alpacaIntraday(symbol, range === "1D" ? "5Min" : "15Min", start).catch(() => null);
        if (!points?.length) points = await yahooIntraday(symbol, range === "1D" ? "5d" : "5d", range === "1D" ? "5m" : "15m").catch(() => []);
        intradayCache.set(key, { at: Date.now(), data: points });
      }
      let filtered = points.map(point => ({ ...point, session: sessionOf(point.time * 1000) }));
      if (ext !== "1") filtered = filtered.filter(point => point.session === "regular");
      if (range === "1D" && filtered.length) {
        const fmt = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t * 1000));
        const lastDay = fmt(filtered.at(-1)!.time);
        filtered = filtered.filter(point => fmt(point.time) === lastDay);
      } else if (range === "5D") {
        const fmt = (t: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(t * 1000));
        const days = [...new Set(filtered.map(point => fmt(point.time)))].slice(-5);
        filtered = filtered.filter(point => days.includes(fmt(point.time)));
      }
      return { symbol, range, intraday: true, points: filtered };
    }
    const cutoff = cutoffFor(range);
    const bars = barsFor(symbol, 1000).filter(bar => !cutoff || bar.date >= cutoff);
    return { symbol, range, intraday: false, points: bars.map(bar => ({ date: bar.date, o: bar.o, h: bar.h, l: bar.l, c: bar.c, v: bar.v })) };
  });

  app.get("/api/portfolio/history", async request => {
    const { range = "3M" } = request.query as { range?: string };
    if (range === "1D") {
      const last = db.prepare("SELECT MAX(date) AS d FROM portfolio_snapshots").get() as { d: string | null };
      const rows = last.d ? db.prepare("SELECT ts, phase, market_value, cost_basis, unrealized, day_change FROM portfolio_snapshots WHERE date = ? ORDER BY ts").all(last.d) : [];
      return { range, intraday: true, date: last.d, points: rows };
    }
    const { points, missing } = portfolioHistory(cutoffFor(range));
    return { range, intraday: false, points, missing, stats: historyStats(points) };
  });

  app.get("/api/alerts", async () => db.prepare("SELECT * FROM alert_events ORDER BY id DESC LIMIT 100").all());
  app.post("/api/alerts/ack", async () => { db.prepare("UPDATE alert_events SET acknowledged = 1 WHERE acknowledged = 0").run(); bus.emit("state"); return { ok: true }; });

  // ───────────── AI analysis (UI side) ─────────────
  app.post("/api/ai/jobs", async request => {
    const body = request.body as { symbols?: string[]; note?: string };
    const all = (db.prepare("SELECT symbol FROM symbols ORDER BY symbol").all() as Array<{ symbol: string }>).map(row => row.symbol);
    const selected = body.symbols?.length ? body.symbols.map(cleanSymbol).filter(symbol => all.includes(symbol)) : all;
    const scope = body.symbols?.length ? "selected" : "all";
    try { return createJob(scope, selected, body.note || ""); }
    catch (error) { throw httpError(400, (error as Error).message); }
  });
  app.get("/api/ai/jobs", async () => ({ jobs: listJobs(), agentLastSeen: Number(getSetting("agent.lastSeen")) || null, agentName: getSetting("agent.lastName") }));
  app.delete("/api/ai/jobs/:id", async request => {
    const id = Number((request.params as { id: string }).id);
    if (!getJob(id)) throw httpError(404, "Job not found");
    finishJob(id, "cancelled");
    return jobView(getJob(id)!);
  });
  /** Remove one symbol from an open job (AI queue). */
  app.delete("/api/ai/jobs/:id/symbols/:symbol", async request => {
    const params = request.params as { id: string; symbol: string };
    return removeSymbolsFromJob(Number(params.id), [cleanSymbol(params.symbol)]);
  });
  /** Remove a symbol from every open job. */
  app.delete("/api/ai/queue/:symbol", async request => {
    const symbol = cleanSymbol((request.params as { symbol: string }).symbol);
    const open = listJobs(200).filter(job => (job.status === "pending" || job.status === "in_progress") && job.symbols.includes(symbol));
    return { jobs: open.map(job => removeSymbolsFromJob(job.id, [symbol])) };
  });
  app.get("/api/analyses/:symbol", async request => {
    const raw = (request.params as { symbol: string }).symbol;
    return raw === "portfolio" ? analysisHistory(null) : analysisHistory(cleanSymbol(raw));
  });

  // ───────────── storage & UI preferences (kept in the DB so they survive re-creating the app / switching browsers) ─────────────
  app.get("/api/storage", async () => storageInfo());
  app.post("/api/storage/backup", async () => {
    const file = backupDatabase("manual");
    return { ok: true, file: file.split("/").pop(), storage: storageInfo() };
  });
  const readPrefs = () => { try { return JSON.parse(getSetting("ui.prefs") || "{}") as Record<string, unknown>; } catch { return {}; } };
  app.get("/api/prefs", async () => readPrefs());
  app.put("/api/prefs", async request => {
    const body = (request.body || {}) as Record<string, unknown>;
    const prefs = readPrefs();
    for (const [key, value] of Object.entries(body)) {
      if (!/^pw\.[A-Za-z0-9._-]{1,60}$/.test(key)) continue;          // only PulseWatch UI keys
      if (JSON.stringify(value)?.length > 2000) continue;
      if (value === null) delete prefs[key]; else prefs[key] = value;
    }
    setSetting("ui.prefs", JSON.stringify(prefs));
    return prefs;
  });

  // ───────────── settings ─────────────
  // ───────────── one-step agent-host setup (Settings → AI agent connection) ─────────────
  const certPem = () => { try { return config.tls ? fs.readFileSync(`${paths.certDir}/cert.pem`, "utf8") : null; } catch { return null; } };

  app.get("/api/setup/agent", async request => {
    const remote = remoteAccess(request.headers.host || "localhost");
    const saved = { ...DEFAULT_SETUP, ...savedSetup() };
    if (!saved.url) saved.url = remote.urls[0] || "";
    return {
      config: saved, remote,
      agents: Object.entries(AGENTS).map(([id, spec]) => ({
        id, label: spec.label, install: spec.install, command: spec.command, modelFlag: spec.modelFlag,
        effortExample: spec.effortArg("LEVEL"), effortLevels: spec.effortLevels, modelExamples: spec.modelExamples, docs: spec.docs,
      })),
    };
  });

  app.post("/api/setup/agent", async request => {
    const body = (request.body || {}) as { config?: Partial<AgentSetupConfig>; link?: boolean };
    const cfg = normalizeSetup(body.config || {});
    saveSetup(cfg);
    const pem = certPem();
    const remote = remoteAccess(request.headers.host || "localhost");
    const script = buildSetupScript(cfg, { token: agentToken(), certPem: pem, fingerprint: remote.certFingerprint, watcher: readWatcherSource() });
    const link = body.link ? createLink(script) : null;
    return {
      config: cfg, agentCmd: agentCommand(cfg), filename: "pulsewatch-agent-setup.sh", script,
      paste: pasteCommand(script),
      link: link ? { command: linkCommand(cfg.url, link.code, pem), expiresAt: link.expiresAt } : null,
    };
  });

  // Public, outside /api: the single-use code IS the credential. Used by  curl … | bash  on the agent host.
  app.get("/setup/agent/:code", async (request, reply) => {
    const script = redeemLink((request.params as { code: string }).code);
    reply.type("text/x-shellscript; charset=utf-8").header("Cache-Control", "no-store");
    return script ?? "echo '✗ This PulseWatch setup link has expired or was already used. Create a new one in PulseWatch → Settings → AI agent connection.' >&2; exit 1\n";
  });

  app.get("/api/settings", async request => {
    const credentials = alpacaCredentials();
    const host = request.headers.host || `localhost:${config.port}`;
    return {
      alpaca: { configured: Boolean(credentials), keyIdLast4: credentials?.keyId.slice(-4) ?? null, feed: credentials?.feed ?? "iex", fromEnv: Boolean(config.alpacaKeyId && !getSetting("alpaca.keyId")) },
      refresh: {
        regular: Number(getSetting("refresh.regular")) || config.refreshRegularSec,
        extended: Number(getSetting("refresh.extended")) || config.refreshExtendedSec,
        closed: Number(getSetting("refresh.closed")) || config.refreshClosedSec,
      },
      agent: { token: agentToken(), tokenFromEnv: Boolean(config.agentToken), baseUrl: `${config.tls ? "https" : "http"}://${host}/api/agent`, remote: remoteAccess(host), lastSeen: Number(getSetting("agent.lastSeen")) || null, lastName: getSetting("agent.lastName") },
      passwordProtected: Boolean(config.password),
      legacyImported: getSetting("legacy.imported"),
      clock: getClock(),
    };
  });

  app.post("/api/settings", async request => {
    const body = request.body as { alpaca?: { keyId?: string; secret?: string; feed?: string; clear?: boolean }; refresh?: { regular?: number; extended?: number; closed?: number } };
    if (body.alpaca?.clear) { setSetting("alpaca.keyId", null); setSetting("alpaca.secret", null); }
    else if (body.alpaca?.keyId && body.alpaca?.secret) {
      const feed = body.alpaca.feed === "sip" ? "sip" : "iex";
      const check = await alpacaVerify(body.alpaca.keyId.trim(), body.alpaca.secret.trim(), feed);
      if (!check.ok) throw httpError(400, `Alpaca rejected the keys (HTTP ${check.status}).`);
      setSetting("alpaca.keyId", body.alpaca.keyId.trim()); setSetting("alpaca.secret", body.alpaca.secret.trim()); setSetting("alpaca.feed", feed);
    }
    if (body.refresh) {
      for (const [key, min] of [["regular", 5], ["extended", 10], ["closed", 60]] as const) {
        const value = Number(body.refresh[key]);
        if (Number.isFinite(value) && value >= min && value <= 3600) setSetting(`refresh.${key}`, String(Math.round(value)));
      }
    }
    void refreshNow(); void syncBars();
    return { ok: true };
  });

  app.post("/api/settings/agent-token/rotate", async () => {
    try { return { token: rotateAgentToken() }; } catch (error) { throw httpError(400, (error as Error).message); }
  });

  app.post("/api/settings/legacy-import", async () => importLegacy(undefined, true) || { symbols: 0, research: 0 });
}
