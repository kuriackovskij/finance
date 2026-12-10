/**
 * US equity session clock. Works without any provider (NYSE holiday table below);
 * when Alpaca is configured its /v2/clock answer overrides "is the regular session open".
 */
export type MarketPhase = "premarket" | "regular" | "afterhours" | "closed";

export type MarketClock = {
  phase: MarketPhase;
  isTradingDay: boolean;
  earlyClose: boolean;
  /** ISO timestamp of the next phase boundary (for countdowns). */
  nextChangeAt: string;
  nextPhase: MarketPhase;
  nextRegularOpen: string;
  timestamp: string;
  source: "alpaca" | "computed";
  /** Today in New York, YYYY-MM-DD. */
  tradingDate: string;
};

const HOLIDAYS = new Set([
  "2026-01-01", "2026-01-19", "2026-02-16", "2026-04-03", "2026-05-25", "2026-06-19", "2026-07-03", "2026-09-07", "2026-11-26", "2026-12-25",
  "2027-01-01", "2027-01-18", "2027-02-15", "2027-03-26", "2027-05-31", "2027-06-18", "2027-07-05", "2027-09-06", "2027-11-25", "2027-12-24",
  "2028-01-17", "2028-02-21", "2028-04-14", "2028-05-29", "2028-06-19", "2028-07-04", "2028-09-04", "2028-11-23", "2028-12-25",
]);
const EARLY_CLOSE = new Set(["2026-11-27", "2026-12-24", "2027-11-26", "2028-07-03", "2028-11-24"]);

const etFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});

export function easternParts(date = new Date()) {
  const parts = etFormatter.formatToParts(date);
  const part = (type: string) => parts.find(item => item.type === type)?.value || "";
  return {
    date: `${part("year")}-${part("month")}-${part("day")}`,
    weekday: part("weekday"),
    minutes: Number(part("hour")) * 60 + Number(part("minute")),
    seconds: Number(part("second")),
  };
}

export function isTradingDay(date: string) {
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return weekday !== 0 && weekday !== 6 && !HOLIDAYS.has(date);
}

/** Converts a New York wall-clock time to a UTC Date (DST-safe). */
export function easternToUtc(date: string, minutes: number) {
  const guess = new Date(`${date}T${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00Z`);
  for (let i = 0; i < 2; i += 1) {
    const parts = easternParts(guess);
    const drift = ((Date.parse(`${parts.date}T00:00:00Z`) - Date.parse(`${date}T00:00:00Z`)) / 60000) + parts.minutes - minutes;
    guess.setUTCMinutes(guess.getUTCMinutes() - drift);
  }
  return guess;
}

function addDays(date: string, days: number) {
  const value = new Date(`${date}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function sessionBounds(date: string) {
  const early = EARLY_CLOSE.has(date);
  return { pre: 240, open: 570, close: early ? 780 : 960, post: early ? 1020 : 1200, early };
}

function nextTradingDay(date: string) {
  let next = addDays(date, 1);
  while (!isTradingDay(next)) next = addDays(next, 1);
  return next;
}

export function computeClock(now = new Date(), alpacaIsOpen?: boolean): MarketClock {
  const et = easternParts(now);
  const trading = isTradingDay(et.date);
  const bounds = sessionBounds(et.date);
  let phase: MarketPhase = "closed";
  if (trading) {
    if (et.minutes >= bounds.pre && et.minutes < bounds.open) phase = "premarket";
    else if (et.minutes >= bounds.open && et.minutes < bounds.close) phase = "regular";
    else if (et.minutes >= bounds.close && et.minutes < bounds.post) phase = "afterhours";
  }
  if (alpacaIsOpen === true) phase = "regular";
  else if (alpacaIsOpen === false && phase === "regular") phase = "closed";

  const following = nextTradingDay(et.date);
  let nextChangeAt: Date; let nextPhase: MarketPhase;
  if (phase === "premarket") { nextChangeAt = easternToUtc(et.date, bounds.open); nextPhase = "regular"; }
  else if (phase === "regular") { nextChangeAt = easternToUtc(et.date, bounds.close); nextPhase = "afterhours"; }
  else if (phase === "afterhours") { nextChangeAt = easternToUtc(et.date, bounds.post); nextPhase = "closed"; }
  else if (trading && et.minutes < bounds.pre) { nextChangeAt = easternToUtc(et.date, bounds.pre); nextPhase = "premarket"; }
  else { nextChangeAt = easternToUtc(following, 240); nextPhase = "premarket"; }

  const regularOpenDate = trading && et.minutes < bounds.open ? et.date : following;
  return {
    phase, isTradingDay: trading, earlyClose: bounds.early,
    nextChangeAt: nextChangeAt.toISOString(), nextPhase,
    nextRegularOpen: easternToUtc(regularOpenDate, 570).toISOString(),
    timestamp: now.toISOString(), source: alpacaIsOpen === undefined ? "computed" : "alpaca", tradingDate: et.date,
  };
}

/** "regular" | "extended" bucket for an intraday bar timestamp. */
export function sessionOf(time: string | number | Date) {
  const minutes = easternParts(new Date(time)).minutes;
  return minutes >= 570 && minutes < 960 ? "regular" as const : "extended" as const;
}
