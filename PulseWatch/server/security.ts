import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { config, paths } from "./config.ts";
import { getSetting, setSetting } from "./db.ts";

// ───────────────────────────── tokens ─────────────────────────────

export function agentToken() {
  if (config.agentToken) return config.agentToken;
  let token = getSetting("agent.token");
  if (!token) { token = `pw_${crypto.randomBytes(24).toString("base64url")}`; setSetting("agent.token", token); }
  return token;
}

export function rotateAgentToken() {
  if (config.agentToken) throw new Error("The agent token is fixed by PW_AGENT_TOKEN in the environment.");
  setSetting("agent.token", null);
  return agentToken();
}

function sessionSecret() {
  let secret = getSetting("session.secret");
  if (!secret) { secret = crypto.randomBytes(32).toString("hex"); setSetting("session.secret", secret); }
  return secret;
}

export function issueSession(days = 30) {
  const expires = Date.now() + days * 86400_000;
  const mac = crypto.createHmac("sha256", sessionSecret()).update(`v1:${expires}`).digest("base64url");
  return { value: `${expires}.${mac}`, maxAge: days * 86400 };
}

export function verifySession(value: string | undefined) {
  if (!value) return false;
  const [expires, mac] = value.split(".");
  if (!expires || !mac || Number(expires) < Date.now()) return false;
  const expected = crypto.createHmac("sha256", sessionSecret()).update(`v1:${expires}`).digest("base64url");
  return safeEqual(mac, expected);
}

export function safeEqual(a: string, b: string) {
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function readCookie(header: string | undefined, name: string) {
  return header?.split(/;\s*/).map(part => part.split("=")).find(([key]) => key === name)?.slice(1).join("=");
}

// ───────────────────────────── TLS ─────────────────────────────

const inContainer = () => fs.existsSync("/.dockerenv") || fs.existsSync("/run/.containerenv");

function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter(info => info && info.family === "IPv4" && !info.internal).map(info => info!.address);
}

/** Self-signed certificate covering localhost, this host's LAN IPs and anything listed in PW_TLS_HOSTS. */
export function ensureCertificate() {
  const certFile = path.join(paths.certDir, "cert.pem");
  const keyFile = path.join(paths.certDir, "key.pem");
  const sanFile = path.join(paths.certDir, "san.txt");
  const extra = (process.env.PW_TLS_HOSTS || "").split(",").map(value => value.trim()).filter(Boolean);
  // Inside a container the hostname (container id) and IPs are random per container — leave them out, otherwise every
  // re-create would mint a new certificate and break browser trust. Real names come from PW_TLS_HOSTS.
  const container = inContainer();
  const names = [...new Set(["localhost", ...(container ? [] : [os.hostname()]), "pulsewatch", "pulsewatch.local", ...extra])];
  const ips = [...new Set(["127.0.0.1", ...(container ? [] : lanAddresses()), ...extra.filter(value => /^\d+\.\d+\.\d+\.\d+$/.test(value))])];
  const dns = names.filter(value => !/^\d+\.\d+\.\d+\.\d+$/.test(value));
  const san = [...dns.map(name => `DNS:${name}`), ...ips.map(ip => `IP:${ip}`)].join(",");

  const userSupplied = fs.existsSync(certFile) && fs.existsSync(keyFile) && !fs.existsSync(sanFile);
  if (userSupplied) return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), san: "user-supplied" };
  // Keep the existing certificate as long as it still covers every required name (it may cover more)
  if (fs.existsSync(certFile) && fs.existsSync(keyFile)) {
    const existing = new Set(fs.readFileSync(sanFile, "utf8").split(","));
    const expiresSoon = (() => { try { return new crypto.X509Certificate(fs.readFileSync(certFile)).validToDate.getTime() - Date.now() < 30 * 86400_000; } catch { return true; } })();
    if (!expiresSoon && san.split(",").every(entry => existing.has(entry))) return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), san: [...existing].join(",") };
  }
  fs.mkdirSync(paths.certDir, { recursive: true });
  const conf = path.join(paths.certDir, "openssl.cnf");
  fs.writeFileSync(conf, [
    "[req]", "distinguished_name = dn", "x509_extensions = ext", "prompt = no",
    "[dn]", "CN = PulseWatch", "O = PulseWatch self-hosted",
    "[ext]", `subjectAltName = ${san}`, "basicConstraints = critical,CA:FALSE", "keyUsage = critical,digitalSignature,keyEncipherment", "extendedKeyUsage = serverAuth",
  ].join("\n"));
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "825", "-keyout", keyFile, "-out", certFile, "-config", conf], { stdio: "pipe" });
  fs.writeFileSync(sanFile, san);
  fs.chmodSync(keyFile, 0o600);
  console.log(`[tls] generated self-signed certificate for ${san}`);
  return { cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile), san };
}
