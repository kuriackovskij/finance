import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.PW_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "pw-test-"));
const { computePosition, technicals } = await import("../portfolio.ts");
const { parseMspCsv, previewImport, applyImport } = await import("../importer.ts");
const { computeClock } = await import("../market/clock.ts");
const { validateSymbolResult } = await import("../ai/jobs.ts");
const { db } = await import("../db.ts");

const CSV = `Id,Symbol,Name,Display Symbol,Exchange,Portfolio,Currency,Shares Owned,Cost Per Share,Commission,Transaction Date,Transaction Time,Purchase Exchange Rate,Purchase Exchange Currencies,Type,Accounting,Accounting Execution Ids,Notes,OutgoingCashLink
"1","IONQ","IonQ, Inc.",,"NYQ","My own portfolio","USD",,,,,,,,,,,,
"2","IONQ","IonQ, Inc.",,"NYQ","My own portfolio","USD","20","50.00","0","2026-05-04 GMT+0100","10:30:00",,,"Buy",,,,
"3","IONQ","IonQ, Inc.",,"NYQ","My own portfolio","USD","8","40.00","1","2026-09-14 GMT+0100","11:00:00",,,"Buy",,,,
        
"4","BRK-B","Berkshire",,"NYQ","My own portfolio","USD",,,,,,,,,,,,
"5","AKAM","Akamai",,"NMS","My own portfolio","USD","10","100","0","2026-05-05 GMT+0100","14:00:00",,,"Buy",,,,
"6","AKAM","Akamai",,"NMS","My own portfolio","USD","4","150","0","2026-07-15 GMT+0100","13:19:00",,,"Sell",,,,
`;

test("parses My Stocks Portfolio CSV (headers, blank lines, BRK-B, sells, time zones)", () => {
  const parsed = parseMspCsv(CSV);
  assert.deepEqual([...parsed.symbols.keys()].sort(), ["AKAM", "BRK.B", "IONQ"]);
  assert.equal(parsed.lots.length, 4);
  assert.equal(parsed.lots[0].traded_at, "2026-05-04T09:30:00.000Z");
  assert.equal(parsed.symbols.get("IONQ")!.exchange, "NYSE");
  assert.equal(parsed.lots.find(lot => lot.symbol === "AKAM" && lot.type === "SELL")!.shares, 4);
});

test("average-cost position with commission and realized P/L", () => {
  const parsed = parseMspCsv(CSV);
  const lots = parsed.lots.map((lot, id) => ({ ...lot, id }));
  const ionq = computePosition("IONQ", lots.filter(lot => lot.symbol === "IONQ"));
  assert.equal(ionq.shares, 28);
  assert.ok(Math.abs(ionq.costBasis - (20 * 50 + 8 * 40 + 1)) < 1e-9);
  const akam = computePosition("AKAM", lots.filter(lot => lot.symbol === "AKAM"));
  assert.equal(akam.shares, 6);
  assert.equal(akam.avgCost, 100);
  assert.equal(akam.realized, 200);
});

test("merge keeps extra watch symbols, rebuild removes them unless asked to keep", () => {
  const now = Date.now();
  db.prepare("INSERT INTO symbols(symbol, name, created_at, updated_at) VALUES('NVDA', 'NVIDIA', ?, ?)").run(now, now);
  db.prepare("INSERT INTO symbols(symbol, name, created_at, updated_at) VALUES('OLD', 'Old holding', ?, ?)").run(now, now);
  db.prepare("INSERT INTO lots(symbol, type, shares, price, traded_at, created_at) VALUES('OLD', 'BUY', 5, 10, '2026-01-01T00:00:00Z', ?)").run(now);

  const merge = previewImport(CSV, "merge", false);
  assert.equal(merge.counts.new, 3);
  assert.equal(merge.counts.kept, 2);
  applyImport(CSV, "merge", false, "t.csv");
  assert.ok(db.prepare("SELECT 1 FROM symbols WHERE symbol = 'NVDA'").get());

  const keep = previewImport(CSV, "rebuild", true);
  assert.deepEqual(keep.rows.filter(row => row.status === "removed").map(row => row.symbol), ["OLD"]);
  applyImport(CSV, "rebuild", false, "t.csv");
  assert.equal(db.prepare("SELECT 1 FROM symbols WHERE symbol IN ('NVDA','OLD')").get(), undefined);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM lots").get() as { n: number }).n, 4);
});

test("market clock phases (EST/EDT, weekend, holiday)", () => {
  assert.equal(computeClock(new Date("2026-12-09T15:00:00Z")).phase, "regular");     // 10:00 ET
  assert.equal(computeClock(new Date("2026-12-09T12:00:00Z")).phase, "premarket");   // 07:00 ET
  assert.equal(computeClock(new Date("2026-12-09T22:00:00Z")).phase, "afterhours");  // 17:00 ET
  assert.equal(computeClock(new Date("2026-07-15T13:45:00Z")).phase, "regular");     // 09:45 EDT
  assert.equal(computeClock(new Date("2026-12-12T15:00:00Z")).phase, "closed");      // Saturday
  assert.equal(computeClock(new Date("2026-12-25T15:00:00Z")).phase, "closed");      // Christmas
  const closed = computeClock(new Date("2026-12-11T23:30:00Z"));                      // Fri 18:30 ET
  assert.equal(closed.nextRegularOpen, "2026-12-14T14:30:00.000Z");
});

test("technicals produce bounded signal and RSI", () => {
  const bars = Array.from({ length: 260 }, (_, i) => ({ date: `2026-01-${String((i % 28) + 1).padStart(2, "0")}`, c: 100 + Math.sin(i / 5) * 5 + i * 0.1 }));
  const result = technicals(bars);
  assert.ok(result.rsi14! >= 0 && result.rsi14! <= 100);
  assert.ok(result.signal >= -5 && result.signal <= 5);
  assert.equal(result.sparkline.length, 30);
});

test("AI result validation fills mechanical zones and rejects bad input", () => {
  const result = validateSymbolResult({ symbol: "akam", rating: "Strong Buy", fairValue: 100, summary: "x" });
  assert.equal(result.symbol, "AKAM");
  assert.equal(result.rating, "strong_buy");
  assert.equal(result.zonesDerived, true);
  assert.deepEqual(result.zones.hold, { low: 95, high: 105 });
  assert.throws(() => validateSymbolResult({ symbol: "AKAM", rating: "moon", fairValue: 1, summary: "x" }));
  assert.throws(() => validateSymbolResult({ symbol: "AKAM", rating: "buy", fairValue: 1, summary: "x" }, new Set(["MSFT"])));
});

test("bulk transaction edit replaces a symbol's lots atomically and rejects oversells", async () => {
  const Fastify = (await import("fastify")).default;
  const { apiRoutes } = await import("../routes/api.ts");
  const app = Fastify();
  await app.register(apiRoutes);
  db.prepare("INSERT OR IGNORE INTO symbols(symbol, name, source, created_at, updated_at) VALUES('EDIT', 'Edit Co', 'manual', 0, 0)").run();
  const put = (lots: unknown[]) => app.inject({ method: "PUT", url: "/api/symbols/EDIT/lots", payload: { lots } });

  let res = await put([
    { type: "BUY", shares: 10, price: 100, commission: 0, tradedAt: "2026-01-02T15:00:00Z" },
    { type: "BUY", shares: 10, price: 200, commission: 0, tradedAt: "2026-02-02T15:00:00Z" },
  ]);
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().avgCost, 150);
  const lots = (await app.inject({ url: "/api/symbols/EDIT/lots" })).json() as Array<{ id: number; price: number }>;
  assert.equal(lots.length, 2);

  // amend the older buy's price, delete the newer one, add a partial sell
  const older = lots.find(lot => lot.price === 100)!;
  res = await put([
    { id: older.id, type: "BUY", shares: 10, price: 90, commission: 0, tradedAt: "2026-01-02T15:00:00Z" },
    { type: "SELL", shares: 4, price: 120, commission: 0, tradedAt: "2026-03-02T15:00:00Z" },
  ]);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual([res.json().transactions, res.json().shares, res.json().avgCost], [2, 6, 90]);

  // a sell dated before any buy is rejected and nothing changes
  res = await put([
    { id: older.id, type: "BUY", shares: 10, price: 90, commission: 0, tradedAt: "2026-01-02T15:00:00Z" },
    { type: "SELL", shares: 4, price: 120, commission: 0, tradedAt: "2025-12-01T15:00:00Z" },
  ]);
  assert.equal(res.statusCode, 400);
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM lots WHERE symbol = 'EDIT'").get() as { n: number }).n, 2);

  // ids from another symbol are refused
  const foreign = db.prepare("SELECT id FROM lots WHERE symbol <> 'EDIT' LIMIT 1").get() as { id: number } | undefined;
  if (foreign) assert.equal((await put([{ id: foreign.id, type: "BUY", shares: 1, price: 1, tradedAt: "2026-01-01T00:00:00Z" }])).statusCode, 400);
  await app.close();
});

test("AI queue: removing symbols edits the job, emptying it cancels, done symbols stay", async () => {
  const { createJob, removeSymbolsFromJob, claimJob, storeSymbolAnalysis, validateSymbolResult, getJob, jobView } = await import("../ai/jobs.ts");
  const job = createJob("selected", ["QA", "QB", "QC"]);
  let view = removeSymbolsFromJob(job.id, ["QB"]);
  assert.deepEqual(view.symbols, ["QA", "QC"]);
  assert.equal(view.status, "pending");

  claimJob(job.id, "test-agent");
  storeSymbolAnalysis(validateSymbolResult({ symbol: "QA", rating: "buy", fairValue: 10, summary: "ok" }), { jobId: job.id, model: "t" });
  view = removeSymbolsFromJob(job.id, ["QA"]); // already researched → kept
  assert.deepEqual(view.symbols, ["QA", "QC"]);
  view = removeSymbolsFromJob(job.id, ["QC"]); // only done symbols left → completes
  assert.equal(view.status, "completed");

  const other = createJob("selected", ["QD"]);
  assert.equal(removeSymbolsFromJob(other.id, ["QD"]).status, "cancelled");
  assert.throws(() => removeSymbolsFromJob(other.id, ["QD"]), /already cancelled/);
  assert.equal(jobView(getJob(other.id)!).status, "cancelled");
});

test("MSP export round-trips through the importer (sells, BRK.B, watch-only, notes, DST)", async () => {
  const { buildMspCsv, mspDateTime } = await import("../exporter.ts");
  assert.deepEqual(mspDateTime("2026-05-04T09:30:00.000Z", "Europe/Dublin"), { date: "2026-05-04 GMT+0100", time: "10:30:00" });
  assert.deepEqual(mspDateTime("2026-12-01T16:36:00.000Z", "Europe/Dublin"), { date: "2026-12-01 GMT+0000", time: "16:36:00" });
  assert.deepEqual(mspDateTime("2026-12-01T16:36:00.000Z", "America/New_York"), { date: "2026-12-01 GMT-0500", time: "11:36:00" });

  applyImport(CSV, "rebuild", false, "t.csv");
  const now = Date.now();
  db.prepare("INSERT OR IGNORE INTO symbols(symbol, name, exchange, source, created_at, updated_at) VALUES('WTCH', 'Watch Only', 'NYSE', 'manual', ?, ?)").run(now, now);
  db.prepare("INSERT OR IGNORE INTO symbols(symbol, name, exchange, source, created_at, updated_at) VALUES('MANU', 'Manual \"Quoted\" Co', 'NASDAQ', 'manual', ?, ?)").run(now, now);
  db.prepare("INSERT INTO lots(symbol, type, shares, price, commission, traded_at, notes, source, created_at) VALUES('MANU', 'BUY', 1.5, 10.25, 1, '2026-03-30T08:05:00.000Z', 'note, with \"quotes\"', 'manual', ?)").run(now);
  db.prepare("INSERT INTO lots(symbol, type, shares, price, commission, traded_at, notes, source, created_at) VALUES('BRK.B', 'BUY', 2, 480, 0, '2026-10-26T14:00:00.000Z', '', 'manual', ?)").run(now);

  const before = db.prepare("SELECT symbol, type, shares, price, commission, traded_at, notes FROM lots ORDER BY symbol, traded_at").all();
  const out = buildMspCsv({ timeZone: "Europe/London" });
  assert.ok(out.csv.includes('"BRK-B"') && out.csv.includes('"NMS"') && out.csv.includes('"Sell"'));
  const parsed = parseMspCsv(out.csv);
  assert.ok(parsed.symbols.has("WTCH") && parsed.symbols.get("WTCH")!.exchange === "NYSE");
  assert.equal(parsed.symbols.get("MANU")!.name, 'Manual "Quoted" Co');

  applyImport(out.csv, "rebuild", false, "roundtrip.csv");
  const after = db.prepare("SELECT symbol, type, shares, price, commission, traded_at, notes FROM lots ORDER BY symbol, traded_at").all();
  assert.deepEqual(after, before);
  assert.ok(db.prepare("SELECT 1 FROM symbols WHERE symbol = 'WTCH'").get(), "watch-only symbol survives a rebuild from the export");
});

test("ECB FX: parses the daily XML and polls politely", async () => {
  const { parseEcbXml, nextDelay } = await import("../market/fx.ts");
  const xml = `<gesmes:Envelope><Cube><Cube time='2026-12-09'><Cube currency='USD' rate='1.0880'/><Cube currency='JPY' rate='162.1'/></Cube></Cube></gesmes:Envelope>`;
  assert.deepEqual(parseEcbXml(xml), { date: "2026-12-09", usdPerEur: 1.088 });
  assert.throws(() => parseEcbXml("<html>maintenance</html>"));
  const rate = { usdPerEur: 1.088, date: "2026-12-09", fetchedAt: 0, checkedAt: 0, source: "ECB" as const };
  const MIN = 60_000;
  assert.equal(nextDelay(rate, new Date("2026-12-10T15:00:00Z")), 10 * MIN);                      // Thu 16:00 CET, today's rate missing → publication window
  assert.equal(nextDelay({ ...rate, date: "2026-12-10" }, new Date("2026-12-10T15:00:00Z")), 60 * MIN); // already have today's
  assert.equal(nextDelay(rate, new Date("2026-12-10T09:00:00Z")), 60 * MIN);                      // morning
  assert.equal(nextDelay(rate, new Date("2026-12-12T15:00:00Z")), 60 * MIN);                      // Saturday
  assert.equal(nextDelay(rate, new Date(), 1), 5 * MIN);
  assert.equal(nextDelay(rate, new Date(), 10), 120 * MIN);                                       // back-off is capped
});

test("storage self-check classifies mounts and backups keep per-kind retention", async () => {
  const { classifyStorage } = await import("../storage.ts");
  const overlay = "194 128 0:65 / / rw,relatime - overlay overlay rw\n";
  const named = overlay + "203 194 254:1 /docker/volumes/pulsewatch_pulsewatch-data/_data /data rw,relatime master:1 - ext4 /dev/vda1 rw\n";
  const anon = overlay + `203 194 254:1 /docker/volumes/${"a".repeat(64)}/_data /data rw - ext4 /dev/vda1 rw\n`;
  const bind = overlay + "203 194 0:99 /Users/me/PulseWatch/data /data rw - fakeowner fakeowner rw\n";
  assert.equal(classifyStorage("/data", overlay, true).kind, "container-layer");
  assert.equal(classifyStorage("/data", overlay, true).persistent, false);
  assert.deepEqual([classifyStorage("/data", named, true).kind, classifyStorage("/data", named, true).source], ["named-volume", "pulsewatch_pulsewatch-data"]);
  assert.equal(classifyStorage("/data", anon, true).persistent, false);
  assert.equal(classifyStorage("/data", bind, true).kind, "host-folder");
  assert.equal(classifyStorage("/data/sub", bind, true).kind, "host-folder");     // nested path under the mount
  assert.equal(classifyStorage("/srv/x", null, false).kind, "local-disk");

  const { backupDatabase } = await import("../db.ts");
  const { paths } = await import("../config.ts");
  for (let i = 0; i < 16; i++) backupDatabase("daily");
  backupDatabase("before-import");
  const files = fs.readdirSync(paths.backups);
  assert.equal(files.filter(name => name.endsWith("-daily.sqlite")).length, 14);
  assert.equal(files.filter(name => name.endsWith("-before-import.sqlite")).length, 1, "daily snapshots never push out import backups");
});

test("symbol prompts carry compact portfolio context (weights, sector overlap, correlation, sizing)", async () => {
  const { buildPortfolioContext } = await import("../ai/context.ts");
  const { symbolPrompt } = await import("../ai/prompt.ts");
  // Three holdings: AAA and BBB move together, CCC moves opposite; WWW is watch-only
  const insert = db.prepare("INSERT OR REPLACE INTO daily_bars(symbol, date, o, h, l, c, v) VALUES(?, ?, 0, 0, 0, ?, 0)");
  let a = 100; let c = 100;
  for (let i = 0; i < 70; i++) {
    const date = new Date(Date.UTC(2026, 6, 1) + i * 86400_000).toISOString().slice(0, 10);
    const r = Math.sin(i * 1.7) * 0.02;
    a *= 1 + r; c *= 1 - r;
    insert.run("CTXA", date, a); insert.run("CTXB", date, a * 2); insert.run("CTXC", date, c); insert.run("CTXW", date, a / 2);
  }
  const pos = (value: number, cost: number) => ({ shares: 10, avgCost: cost / 10, costBasis: cost, realized: 0, firstBuy: "2026-05-01T00:00:00Z", lots: 2, value, unrealized: value - cost, unrealizedPct: 0, dayChange: 0, extChange: 0, weight: 0 });
  const item = (symbol: string, sector: string, position: unknown) => ({ symbol, name: symbol, sector, industry: null, quote: { price: 50 }, technicals: { low52: 40, high52: 140, perf: {} }, position, analysis: null });
  const state = {
    summary: { marketValue: 10000, watching: 1, unrealized: 0, unrealizedPct: 0, dayChange: 0 },
    items: [
      item("CTXA", "Technology", pos(6000, 5000)), item("CTXB", "Technology", pos(3000, 3000)),
      item("CTXC", "Energy", pos(1000, 1500)), item("CTXW", "Technology", null),
    ],
    portfolioAnalysis: { createdAt: Date.UTC(2026, 11, 1), payload: { actions: [{ symbol: "CTXA", action: "trim", priority: "high", rationale: "Too large." }], concentrationWarnings: ["CTXA is 60% of the portfolio"] } },
  } as never;
  const ctx = buildPortfolioContext(state);
  const text = ctx.section((state as { items: never[] }).items[0]).join("\n");
  assert.match(text, /#1 of 3 by weight at 60\.0%/);
  assert.match(text, /Sector Technology: 90\.0% of the portfolio across 2 holding\(s\) incl\. this one\. Other holdings in it: CTXB 30\.0%/);
  assert.match(text, /Moves most with: CTXB 1\.00, CTXC -1\.00/);
  assert.match(text, /Last portfolio review \(2026-12-01\): trim \(high priority\)/);
  assert.match(text, /Concentration warning/);
  const watch = ctx.section((state as { items: never[] }).items[3]).join("\n");
  assert.match(watch, /A 2% starter position ≈ \$200 ≈ 4\.0 shares/);
  assert.match(watch, /Other holdings in it: CTXA 60\.0%, CTXB 30\.0%/);
  // the whole prompt includes the section and does not list unrelated holdings outside it
  const prompt = symbolPrompt((state as { items: never[] }).items[2], { ...(state as object), items: (state as { items: unknown[] }).items } as never);
  assert.match(prompt, /## Portfolio context/);
});

test("analyses record the agent that claimed the job (configured name) and the model it reports", async () => {
  const Fastify = (await import("fastify")).default;
  const { agentRoutes } = await import("../routes/agent.ts");
  const { createJob, latestAnalyses } = await import("../ai/jobs.ts");
  const { getSetting } = await import("../db.ts");
  const app = Fastify();
  await app.register(agentRoutes);
  db.prepare("INSERT OR IGNORE INTO symbols(symbol, name, source, created_at, updated_at) VALUES('NAMEX', 'Name Co', 'manual', 0, 0)").run();
  const job = createJob("selected", ["NAMEX"]);
  const watcher = "Claude Code (opus, high effort) via pw-watch";
  let res = await app.inject({ method: "POST", url: `/api/agent/jobs/${job.id}/claim`, headers: { "x-agent-name": watcher } });
  assert.equal(res.statusCode, 200, res.body);
  // the agent's own curl: no name header
  res = await app.inject({ method: "POST", url: `/api/agent/jobs/${job.id}/results`, payload: { model: "claude-opus-5-5", results: [{ symbol: "NAMEX", rating: "buy", fairValue: 120, summary: "ok" }] } });
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(res.json().accepted, ["NAMEX"]);
  const stored = latestAnalyses().get("NAMEX")!;
  assert.equal(stored.agent, watcher);
  assert.equal(stored.model, "claude-opus-5-5");
  assert.equal(getSetting("agent.lastName"), watcher, "anonymous agent calls must not replace the configured name");
  const { buildState } = await import("../state.ts");
  const item = buildState().items.find(entry => entry.symbol === "NAMEX")!;
  assert.equal(item.analysis?.agent, watcher);
});

test("cash ledger: deposits, trades paid from / kept as cash, withdrawals, overwrite, edits, imports never change it", async () => {
  const Fastify = (await import("fastify")).default;
  const { apiRoutes } = await import("../routes/api.ts");
  const { cashBalance } = await import("../cash.ts");
  const app = Fastify();
  await app.register(apiRoutes);
  db.exec("DELETE FROM cash_ledger");
  db.prepare("INSERT OR IGNORE INTO symbols(symbol, name, source, created_at, updated_at) VALUES('CASHX', 'Cash Co', 'manual', 0, 0)").run();
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });
  const balance = async () => (await app.inject({ url: "/api/cash" })).json().balance as number;

  assert.equal((await post("/api/cash", { kind: "deposit", amount: 10000 })).statusCode, 200);
  assert.equal(await balance(), 10000);
  // default: buy paid from cash (cost incl. commission)
  let res = await post("/api/symbols/CASHX/lots", { type: "BUY", shares: 10, price: 100, commission: 5, tradedAt: "2026-03-01T15:00:00Z" });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await balance(), 10000 - 1005);
  // external buy: cash untouched
  await post("/api/symbols/CASHX/lots", { type: "BUY", shares: 5, price: 100, tradedAt: "2026-03-02T15:00:00Z", cash: "external" });
  assert.equal(await balance(), 8995);
  // sale kept as cash (default), sale withdrawn: net zero but recorded
  await post("/api/symbols/CASHX/lots", { type: "SELL", shares: 2, price: 150, commission: 1, tradedAt: "2026-03-03T15:00:00Z" });
  assert.equal(await balance(), 8995 + 299);
  await post("/api/symbols/CASHX/lots", { type: "SELL", shares: 1, price: 150, tradedAt: "2026-03-04T15:00:00Z", cash: "withdraw" });
  assert.equal(await balance(), 9294);
  const kinds = ((await app.inject({ url: "/api/cash" })).json().history as Array<{ kind: string }>).map(entry => entry.kind);
  assert.deepEqual(kinds.slice(0, 2), ["withdrawal", "sell"]);

  // editing a trade's price updates its cash entry in place; the mode is kept
  const lots = (await app.inject({ url: "/api/symbols/CASHX/lots" })).json() as Array<{ id: number; type: string; shares: number; price: number; commission: number; traded_at: string; cash: string }>;
  const firstBuy = lots.find(lot => lot.type === "BUY" && lot.cash === "cash")!;
  const edited = lots.map(lot => ({ id: lot.id, type: lot.type, shares: lot.shares, price: lot.id === firstBuy.id ? 90 : lot.price, commission: lot.commission, tradedAt: lot.traded_at }));
  res = await app.inject({ method: "PUT", url: "/api/symbols/CASHX/lots", payload: { lots: edited } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await balance(), 9294 + 100); // 10 sh × $10 cheaper
  // deleting a trade in the editor undoes its cash effect
  res = await app.inject({ method: "PUT", url: "/api/symbols/CASHX/lots", payload: { lots: edited.filter(lot => lot.id !== firstBuy.id) } });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await balance(), 9394 + 905);

  // overwrite resets the running balance; later entries add to it
  await post("/api/cash", { kind: "set", amount: 5000 });
  await post("/api/cash", { kind: "withdrawal", amount: 250 });
  assert.equal(await balance(), 4750);
  assert.equal((await post("/api/cash", { kind: "withdrawal", amount: -5 })).statusCode, 400);

  // a CSV import that removes trades keeps the balance (entries are unlinked, not deleted)
  db.exec("DELETE FROM lots WHERE symbol = 'CASHX'");
  assert.equal(cashBalance(), 4750);
  // trade-linked entries can't be deleted from the cash history; manual ones can
  const history = (await app.inject({ url: "/api/cash" })).json().history as Array<{ id: number; kind: string; linked: boolean }>;
  const manual = history.find(entry => entry.kind === "withdrawal" && !entry.linked)!;
  assert.equal((await app.inject({ method: "DELETE", url: `/api/cash/${manual.id}` })).statusCode, 200);
  assert.equal(cashBalance(), 5000);

  // portfolio value and weights include cash
  const { buildState } = await import("../state.ts");
  const s = buildState().summary;
  assert.equal(s.cash, 5000);
  assert.equal(s.totalValue, s.marketValue + 5000);
});

test("AI results keep executable moves (from/to symbol or CASH with $) and the portfolio cash plan", async () => {
  const { validatePortfolioResult } = await import("../ai/jobs.ts");
  const result = validateSymbolResult({
    symbol: "AKAM", rating: "hold", fairValue: 100, summary: "ok",
    positionAction: { action: "trim", rationale: "Too large", amountUsd: 4000, shares: 36, moves: [{ from: "AKAM", to: "MSFT", amountUsd: 2500 }, { from: "akam", to: "cash", amountUsd: 1500 }, { from: "X", to: "X", amountUsd: 1 }, { from: "AKAM", to: "AMD", amountUsd: -3 }] },
  });
  assert.equal(result.positionAction.amountUsd, 4000);
  assert.deepEqual(result.positionAction.moves, [{ from: "AKAM", to: "MSFT", amountUsd: 2500 }, { from: "AKAM", to: "CASH", amountUsd: 1500 }]);
  const review = validatePortfolioResult({ summary: "ok", cashPlan: "Deploy $3k into MSFT", actions: [{ symbol: "AMD", action: "start", priority: "high", rationale: "x", amountUsd: 2000, moves: [{ from: "CASH", to: "AMD", amountUsd: 2000 }] }] });
  assert.equal(review.cashPlan, "Deploy $3k into MSFT");
  assert.deepEqual(review.actions[0].moves, [{ from: "CASH", to: "AMD", amountUsd: 2000 }]);
});
