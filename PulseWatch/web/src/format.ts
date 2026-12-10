const nf = (min: number, max: number) => new Intl.NumberFormat("en-US", { minimumFractionDigits: min, maximumFractionDigits: max });
const cache = new Map<string, Intl.NumberFormat>();
function fmt(min: number, max: number) {
  const key = `${min}:${max}`;
  if (!cache.has(key)) cache.set(key, nf(min, max));
  return cache.get(key)!;
}

export const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/** Price with sensible precision: 4 dp below $1, 2 dp otherwise. */
export function price(value: number | null | undefined) {
  if (!isNum(value)) return "—";
  return `$${fmt(value < 1 ? 4 : 2, value < 1 ? 4 : 2).format(value)}`;
}

export function money(value: number | null | undefined, digits = 2) {
  if (!isNum(value)) return "—";
  const sign = value < 0 ? "−" : "";
  return `${sign}$${fmt(digits, digits).format(Math.abs(value))}`;
}

export function signedMoney(value: number | null | undefined, digits = 2) {
  if (!isNum(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}$${fmt(digits, digits).format(Math.abs(value))}`;
}

export function compactMoney(value: number | null | undefined) {
  if (!isNum(value)) return "—";
  const abs = Math.abs(value);
  const sign = value < 0 ? "−" : "";
  if (abs >= 1e12) return `${sign}$${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e4) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return money(value, 0);
}

export function pct(value: number | null | undefined, digits = 2) {
  if (!isNum(value)) return "—";
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}${Math.abs(value).toFixed(digits)}%`;
}

export function plainPct(value: number | null | undefined, digits = 1) {
  return isNum(value) ? `${value.toFixed(digits)}%` : "—";
}

export function shares(value: number | null | undefined) {
  if (!isNum(value)) return "—";
  return fmt(0, 4).format(value);
}

export function compactNumber(value: number | null | undefined) {
  if (!isNum(value)) return "—";
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

export const tone = (value: number | null | undefined) => (!isNum(value) || Math.abs(value) < 1e-9 ? "flat" : value > 0 ? "up" : "down");
export const arrow = (value: number | null | undefined) => (!isNum(value) || Math.abs(value) < 1e-9 ? "•" : value > 0 ? "▲" : "▼");

export function date(value: number | string | null | undefined, opts: Intl.DateTimeFormatOptions = { month: "short", day: "numeric", year: "numeric" }) {
  if (value === null || value === undefined || value === "") return "—";
  const d = typeof value === "number" ? new Date(value) : new Date(value.length === 10 ? `${value}T12:00:00Z` : value);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString(undefined, opts);
}

export function dateTime(value: number | string | null | undefined) {
  if (value === null || value === undefined) return "—";
  const d = new Date(value);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function ago(value: number | null | undefined) {
  if (!value) return "never";
  const seconds = Math.round((Date.now() - value) / 1000);
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86400) return `${Math.round(seconds / 3600)} h ago`;
  return `${Math.round(seconds / 86400)} d ago`;
}

export function countdown(iso: string, now = Date.now()) {
  const ms = Math.max(0, Date.parse(iso) - now);
  const h = Math.floor(ms / 3600_000); const m = Math.floor((ms % 3600_000) / 60_000); const s = Math.floor((ms % 60_000) / 1000);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}m ${String(s).padStart(2, "0")}s`;
}

export const RATING_LABEL: Record<string, string> = { strong_buy: "Strong buy", buy: "Buy", hold: "Hold", reduce: "Reduce", sell: "Sell" };
export const ZONE_LABEL: Record<string, string> = { strong_buy: "Strong-buy zone", buy: "Buy zone", hold: "Hold zone", profit_take: "Profit-taking zone", sell: "Sell / reduce zone" };
export const ACTION_LABEL: Record<string, string> = { start: "Start position", add: "Add", hold: "Hold", trim: "Trim", exit: "Exit", avoid: "Avoid", watch: "Watch" };
export const PHASE_LABEL: Record<string, string> = { regular: "Market open", premarket: "Pre-market", afterhours: "After-hours", closed: "Market closed" };
