/**
 * EUR/USD from the European Central Bank's daily reference rates (no key needed).
 *
 * The ECB publishes once per TARGET working day around 16:00 CET, so polling is adaptive and cheap:
 *   - publication window (weekday 15:45–18:00 CET, today's rate not in yet): every 10 min
 *   - otherwise: every 60 min, as a conditional request (If-Modified-Since → usually "304 Not Modified")
 *   - errors: exponential back-off 5 → 10 → 20 … max 120 min
 * That is ~30–40 tiny requests a day. The last rate is persisted, so restarts don't refetch needlessly.
 */
import { getSetting, setSetting } from "../db.ts";
import { bus, health } from "./engine.ts";

const URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
const MIN = 60_000;

export type FxRate = { usdPerEur: number; date: string; fetchedAt: number; checkedAt: number; source: "ECB" };

let current: FxRate | null = (() => {
  try { return JSON.parse(getSetting("fx.eurusd") || "null") as FxRate | null; } catch { return null; }
})();
let lastModified: string | null = getSetting("fx.lastModified");
let failures = 0;
let timer: NodeJS.Timeout | null = null;

export const fxRate = () => current;

function cetParts(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
    .formatToParts(now).map(part => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, minutes: Number(parts.hour) * 60 + Number(parts.minute), weekend: parts.weekday === "Sat" || parts.weekday === "Sun" };
}

export function nextDelay(rate: FxRate | null, now = new Date(), failureCount = 0) {
  if (failureCount > 0) return Math.min(120, 5 * 2 ** (failureCount - 1)) * MIN;
  const cet = cetParts(now);
  const inWindow = !cet.weekend && cet.minutes >= 15 * 60 + 45 && cet.minutes <= 18 * 60;
  if (inWindow && rate?.date !== cet.date) return 10 * MIN;
  return 60 * MIN;
}

export function parseEcbXml(xml: string) {
  const date = /time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(xml)?.[1];
  const rate = Number(/currency=['"]USD['"]\s+rate=['"]([\d.]+)['"]/.exec(xml)?.[1]);
  if (!date || !(rate > 0)) throw new Error("ECB response did not contain a USD rate");
  return { date, usdPerEur: rate };
}

async function check() {
  const now = Date.now();
  try {
    const response = await fetch(URL, {
      headers: { "User-Agent": "PulseWatch/2.0 (self-hosted portfolio tracker)", ...(lastModified && current ? { "If-Modified-Since": lastModified } : {}) },
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status === 304 && current) {
      current = { ...current, checkedAt: now };
    } else {
      if (!response.ok) throw new Error(`ECB HTTP ${response.status}`);
      const parsed = parseEcbXml(await response.text());
      const changed = !current || current.date !== parsed.date || current.usdPerEur !== parsed.usdPerEur;
      current = { ...parsed, fetchedAt: changed ? now : current!.fetchedAt, checkedAt: now, source: "ECB" };
      lastModified = response.headers.get("last-modified");
      setSetting("fx.lastModified", lastModified);
      if (changed) bus.emit("state");
    }
    setSetting("fx.eurusd", JSON.stringify(current));
    failures = 0;
    health.ecb = { name: "ECB FX", ok: true, lastOk: now, note: `1 EUR = ${current.usdPerEur} USD · reference rate of ${current.date}` };
  } catch (error) {
    failures += 1;
    health.ecb = { name: "ECB FX", ok: false, lastError: `${(error as Error).message}${current ? ` · using rate of ${current.date}` : ""}` };
  }
}

export function startFx() {
  const loop = async () => { await check(); timer = setTimeout(loop, nextDelay(current, new Date(), failures)); };
  // Fresh enough from the last run? Wait for the regular schedule instead of hitting the ECB on every restart.
  const age = current ? Date.now() - current.checkedAt : Infinity;
  const first = age < 30 * MIN ? 30 * MIN - age : 0;
  if (current) health.ecb = { name: "ECB FX", ok: true, lastOk: current.checkedAt, note: `1 EUR = ${current.usdPerEur} USD · reference rate of ${current.date}` };
  timer = setTimeout(loop, first);
  return () => { if (timer) clearTimeout(timer); };
}
