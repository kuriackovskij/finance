import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

function num(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

export const config = {
  root: path.resolve(here, ".."),
  dataDir: path.resolve(process.env.PW_DATA_DIR || path.resolve(here, "../data")),
  host: process.env.PW_HOST || "0.0.0.0",
  port: num("PW_PORT", 8443),
  tls: (process.env.PW_TLS || "on").toLowerCase() !== "off",
  /** Optional UI password. When empty the UI is open to anyone on the LAN. */
  password: process.env.PW_PASSWORD || "",
  /** Optional fixed agent token. When empty one is generated and stored in the DB. */
  agentToken: process.env.PW_AGENT_TOKEN || "",
  alpacaKeyId: process.env.ALPACA_KEY_ID || "",
  alpacaSecret: process.env.ALPACA_SECRET_KEY || "",
  alpacaFeed: process.env.ALPACA_FEED || "iex",
  refreshRegularSec: num("PW_REFRESH_REGULAR", 15),
  refreshExtendedSec: num("PW_REFRESH_EXTENDED", 30),
  refreshClosedSec: num("PW_REFRESH_CLOSED", 300),
  /** Minutes after which an in-progress AI job without activity is re-queued. */
  jobLeaseMinutes: num("PW_JOB_LEASE_MINUTES", 45),
  legacySeed: process.env.PW_LEGACY_SEED || path.resolve(here, "../seed/legacy-live-data.json"),
  webDist: path.resolve(here, "../web/dist"),
};

export const paths = {
  db: path.join(config.dataDir, "pulsewatch.sqlite"),
  certDir: path.join(config.dataDir, "certs"),
  backups: path.join(config.dataDir, "backups"),
};
