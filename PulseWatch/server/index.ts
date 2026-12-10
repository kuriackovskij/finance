import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import fs from "node:fs";
import os from "node:os";
import { config } from "./config.ts";
import { autoBackup, closeDatabase } from "./db.ts";
import { storageInfo } from "./storage.ts";
import { agentToken, ensureCertificate, issueSession, readCookie, safeEqual, verifySession } from "./security.ts";
import { importLegacy } from "./legacy.ts";
import { bus, startEngine } from "./market/engine.ts";
import { startFx } from "./market/fx.ts";
import { apiRoutes } from "./routes/api.ts";
import { agentRoutes } from "./routes/agent.ts";

const tls = config.tls ? ensureCertificate() : null;

const app = Fastify({
  logger: { level: process.env.PW_LOG_LEVEL || "warn" },
  bodyLimit: 10 * 1024 * 1024,
  ...(tls ? { https: { cert: tls.cert, key: tls.key } } : {}),
});

const SESSION_COOKIE = "pw_session";

// ───────────── auth ─────────────
app.addHook("onRequest", async (request, reply) => {
  const url = request.url.split("?")[0];
  if (!url.startsWith("/api/") || url === "/api/health" || url === "/api/login" || url === "/api/session") return;
  const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, "") || "";
  const isAgent = Boolean(bearer) && safeEqual(bearer, agentToken());
  if (url.startsWith("/api/agent")) {
    if (!isAgent) return reply.code(401).send({ error: "Agent token required (Authorization: Bearer <token>). Find it in PulseWatch → Settings → AI agent." });
    return;
  }
  if (isAgent || !config.password) return;
  if (!verifySession(readCookie(request.headers.cookie, SESSION_COOKIE))) return reply.code(401).send({ error: "Login required" });
});

// Public certificate (not the key) so browsers / agents can trust this instance explicitly
app.get("/cert.pem", async (_request, reply) => {
  if (!tls) return reply.code(404).send("TLS disabled");
  return reply.type("application/x-pem-file").header("Content-Disposition", 'attachment; filename="pulsewatch-cert.pem"').send(tls.cert);
});

app.get("/api/health", async () => ({ ok: true, version: "2.0.0", time: new Date().toISOString() }));

app.get("/api/session", async request => ({
  passwordProtected: Boolean(config.password),
  authenticated: !config.password || verifySession(readCookie(request.headers.cookie, SESSION_COOKIE)),
}));

app.post("/api/login", async (request, reply) => {
  const password = String((request.body as { password?: string } | undefined)?.password || "");
  if (!config.password) return { ok: true };
  if (!safeEqual(password, config.password)) {
    await new Promise(resolve => setTimeout(resolve, 600));
    return reply.code(401).send({ error: "Wrong password" });
  }
  const session = issueSession();
  reply.header("Set-Cookie", `${SESSION_COOKIE}=${session.value}; Path=/; Max-Age=${session.maxAge}; HttpOnly; SameSite=Strict${tls ? "; Secure" : ""}`);
  return { ok: true };
});

app.post("/api/logout", async (_request, reply) => {
  reply.header("Set-Cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
  return { ok: true };
});

app.setErrorHandler((error, _request, reply) => {
  const status = (error as { statusCode?: number }).statusCode || 500;
  if (status >= 500) console.error(error);
  reply.code(status).send({ error: status >= 500 ? "Internal error — see server log" : (error as Error).message });
});

await app.register(apiRoutes);
await app.register(agentRoutes);

// ───────────── web UI ─────────────
if (fs.existsSync(config.webDist)) {
  await app.register(fastifyStatic, { root: config.webDist, wildcard: false, maxAge: "1h", setHeaders: (reply, file) => { if (file.endsWith("index.html")) reply.header("Cache-Control", "no-cache"); } });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/")) return reply.code(404).send({ error: "Not found" });
    return reply.type("text/html").header("Cache-Control", "no-cache").send(fs.readFileSync(`${config.webDist}/index.html`));
  });
} else {
  app.get("/", async () => ({ message: "Web UI not built. Run `npm run build` (or use `npm run dev:web` for development)." }));
}

importLegacy();
startEngine();
startFx();

// Persistence self-check + daily safety snapshots of the database
const storage = storageInfo();
console.log(`[storage] ${storage.persistent ? "persistent" : "NOT PERSISTENT"} · ${storage.kind} · ${storage.detail}`);
if (!storage.persistent) console.warn("\n  ⚠  WARNING: PulseWatch data is not on persistent storage and will be lost when the container is re-created.\n");
setTimeout(() => autoBackup(), 60_000).unref();
setInterval(() => autoBackup(), 3600_000).unref();

await app.listen({ host: config.host, port: config.port });
const scheme = tls ? "https" : "http";
const lan = Object.values(os.networkInterfaces()).flat().filter(info => info && info.family === "IPv4" && !info.internal).map(info => `${scheme}://${info!.address}:${config.port}`);
console.log(`\n  PulseWatch is running\n  → ${scheme}://localhost:${config.port}\n${lan.map(url => `  → ${url}`).join("\n")}\n  data: ${config.dataDir} (${storage.persistent ? storage.kind : "NOT PERSISTENT"})${config.password ? "\n  UI password: enabled" : ""}\n`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    bus.emit("shutdown");
    setTimeout(() => { closeDatabase(); process.exit(0); }, 3000).unref();
    await app.close();
    closeDatabase();
    process.exit(0);
  });
}
