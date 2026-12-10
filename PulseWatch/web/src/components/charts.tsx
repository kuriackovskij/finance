import { useEffect, useMemo, useRef, useState } from "react";
import {
  createChart, LineSeries, AreaSeries, CandlestickSeries, HistogramSeries, LineStyle, ColorType, CrosshairMode,
  type IChartApi, type ISeriesApi, type Time, type UTCTimestamp, type SeriesType,
} from "lightweight-charts";
import { api } from "../api.ts";
import { date, money, pct, price, signedMoney, tone } from "../format.ts";
import { Seg } from "./ui.tsx";
import type { Zones } from "../../../server/ai/jobs.ts";

function css(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

const etTime = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hour12: false });
const etDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
const dayLabel = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });

function timeLabel(time: Time, intraday: boolean) {
  if (typeof time === "number") return intraday ? `${etDay.format(time * 1000)} ${etTime.format(time * 1000)} ET` : etDay.format(time * 1000);
  if (typeof time === "string") return date(time);
  return date(`${time.year}-${String(time.month).padStart(2, "0")}-${String(time.day).padStart(2, "0")}`);
}

function baseChart(el: HTMLElement, intraday: boolean): IChartApi {
  return createChart(el, {
    autoSize: true,
    layout: { background: { type: ColorType.Solid, color: "transparent" }, textColor: css("--text-3"), fontFamily: css("--font") || "Inter, system-ui", fontSize: 12, attributionLogo: false },
    grid: { vertLines: { visible: false }, horzLines: { color: css("--grid") } },
    rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.18 } },
    timeScale: {
      borderVisible: false, timeVisible: intraday, secondsVisible: false, rightOffset: 2,
      tickMarkFormatter: (time: Time) => {
        if (typeof time === "number") return intraday ? etTime.format(time * 1000) : etDay.format(time * 1000);
        const iso = typeof time === "string" ? time : `${time.year}-${String(time.month).padStart(2, "0")}-${String(time.day).padStart(2, "0")}`;
        return dayLabel.format(new Date(`${iso}T12:00:00Z`));
      },
    },
    localization: { timeFormatter: (time: Time) => timeLabel(time, intraday), priceFormatter: (value: number) => (value >= 1000 ? value.toFixed(0) : value.toFixed(2)) },
    crosshair: { mode: CrosshairMode.Magnet, vertLine: { color: css("--text-3"), width: 1, style: LineStyle.Solid, labelBackgroundColor: css("--surface-3") }, horzLine: { color: css("--text-3"), labelBackgroundColor: css("--surface-3") } },
    handleScale: { mouseWheel: false }, handleScroll: { mouseWheel: false, pressedMouseMove: true },
  });
}

// ───────────────────────────── symbol price chart ─────────────────────────────

type HistoryResponse = { intraday: boolean; points: Array<{ time?: number; date?: string; o: number; h: number; l: number; c: number; v: number; session?: "regular" | "extended" }> };

export const PRICE_RANGES = ["1D", "5D", "1M", "3M", "6M", "YTD", "1Y", "2Y"] as const;
export type PriceRange = typeof PRICE_RANGES[number];

export function PriceChart({ symbol, avgCost, zones, fairValue, alertAbove, alertBelow, theme }: {
  symbol: string; avgCost?: number | null; zones?: Zones; fairValue?: number | null; alertAbove?: number | null; alertBelow?: number | null; theme: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<PriceRange>("3M");
  const [style, setStyle] = useState<"line" | "candles">("line");
  const [ext, setExt] = useState(true);
  const [data, setData] = useState<HistoryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; label: string; o: number; h: number; l: number; c: number; v: number; change: number; session?: string } | null>(null);
  const [overlays, setOverlays] = useState({ cost: true, zones: true });

  useEffect(() => {
    let cancelled = false;
    setError(null);
    api<HistoryResponse>(`/api/history/${encodeURIComponent(symbol)}?range=${range}&ext=${ext ? 1 : 0}`)
      .then(result => { if (!cancelled) setData(result); })
      .catch(err => { if (!cancelled) setError(err.message); });
    return () => { cancelled = true; };
  }, [symbol, range, ext]);

  useEffect(() => {
    if (!box.current || !data) return;
    const intraday = data.intraday;
    const chart = baseChart(box.current, intraday);
    const points = data.points.map(point => ({ ...point, t: (intraday ? point.time : point.date) as Time }));
    if (!points.length) return () => chart.remove();
    const first = points[0].c; const last = points.at(-1)!.c;
    const up = last >= first;
    const colorUp = css("--up"); const colorDown = css("--down"); const accent = css("--accent"); const warn = css("--warn");
    let main: ISeriesApi<SeriesType>;
    if (style === "candles") {
      main = chart.addSeries(CandlestickSeries, { upColor: colorUp, downColor: colorDown, borderVisible: false, wickUpColor: colorUp, wickDownColor: colorDown, priceLineVisible: false });
      main.setData(points.map(point => ({ time: point.t, open: point.o, high: point.h, low: point.l, close: point.c })));
    } else if (intraday) {
      // regular session in the trend colour, extended hours faded so the session boundary is visible
      main = chart.addSeries(LineSeries, { lineWidth: 2, priceLineVisible: false, lastValueVisible: true, color: up ? colorUp : colorDown });
      main.setData(points.map(point => ({ time: point.t, value: point.c, color: point.session === "extended" ? `${warn}99` : up ? colorUp : colorDown })));
      main.createPriceLine({ price: first, color: css("--text-3"), lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false, title: "" });
    } else {
      const color = up ? colorUp : colorDown;
      main = chart.addSeries(AreaSeries, { lineColor: color, lineWidth: 2, topColor: `${color}38`, bottomColor: `${color}00`, priceLineVisible: false });
      main.setData(points.map(point => ({ time: point.t, value: point.c })));
    }
    const volume = chart.addSeries(HistogramSeries, { priceScaleId: "vol", priceFormat: { type: "volume" }, lastValueVisible: false, priceLineVisible: false });
    chart.priceScale("vol").applyOptions({ scaleMargins: { top: 0.86, bottom: 0 }, visible: false });
    volume.setData(points.map((point, index) => ({ time: point.t, value: point.v || 0, color: (index && point.c < points[index - 1].c) ? `${colorDown}55` : `${colorUp}55` })));

    const line = (value: number | null | undefined, color: string, title: string, styleLine = LineStyle.Dashed) => {
      if (value && value > 0) main.createPriceLine({ price: value, color, lineWidth: 1, lineStyle: styleLine, axisLabelVisible: true, title });
    };
    if (overlays.cost) line(avgCost, accent, "Avg cost");
    if (overlays.zones) {
      const ai = css("--ai");
      line(fairValue, ai, "Fair value", LineStyle.Solid);
      if (zones?.buy) line(zones.buy.high, `${colorUp}cc`, "Buy ≤");
      if (zones?.strongBuy) line(zones.strongBuy.high, colorUp, "Strong buy ≤");
      if (zones?.profitTake) line(zones.profitTake.low, `${warn}cc`, "Take profit ≥");
      if (zones?.sellReduce) line(zones.sellReduce.low, colorDown, "Sell ≥");
    }
    line(alertAbove, warn, "Alert ▲", LineStyle.SparseDotted);
    line(alertBelow, warn, "Alert ▼", LineStyle.SparseDotted);
    chart.timeScale().fitContent();

    chart.subscribeCrosshairMove(param => {
      if (!param.point || param.time === undefined) { setTip(null); return; }
      const index = points.findIndex(point => point.t === param.time);
      if (index < 0) { setTip(null); return; }
      const point = points[index];
      setTip({ x: param.point.x, y: param.point.y, label: timeLabel(param.time, intraday), o: point.o, h: point.h, l: point.l, c: point.c, v: point.v, change: (point.c / first - 1) * 100, session: point.session });
    });
    return () => chart.remove();
  }, [data, style, theme, avgCost, fairValue, zones, alertAbove, alertBelow, overlays]);

  const summary = useMemo(() => {
    if (!data?.points.length) return null;
    const first = data.points[0].c; const last = data.points.at(-1)!.c;
    const high = Math.max(...data.points.map(point => point.h)); const low = Math.min(...data.points.map(point => point.l));
    return { change: last - first, changePct: (last / first - 1) * 100, high, low };
  }, [data]);

  return (
    <div className="card">
      <div className="card-head" style={{ flexWrap: "wrap" }}>
        <div style={{ display: "flex", gap: 14, alignItems: "center" }}>
          <Seg value={range} options={[...PRICE_RANGES]} onChange={setRange} />
          {summary && <span className={`chg ${tone(summary.change)}`}>{signedMoney(summary.change)} ({pct(summary.changePct)}) <span className="faint" style={{ fontWeight: 500 }}>· {range}</span></span>}
        </div>
        <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
          {(range === "1D" || range === "5D") && <label className="check muted"><input type="checkbox" checked={ext} onChange={event => setExt(event.target.checked)} /> Extended hours</label>}
          <label className="check muted"><input type="checkbox" checked={overlays.cost} onChange={event => setOverlays({ ...overlays, cost: event.target.checked })} /> Avg cost</label>
          <label className="check muted"><input type="checkbox" checked={overlays.zones} onChange={event => setOverlays({ ...overlays, zones: event.target.checked })} /> AI zones</label>
          <Seg value={style} options={[["line", "Line"], ["candles", "Candles"]]} onChange={setStyle} />
        </div>
      </div>
      <div style={{ padding: "0 12px 12px" }}>
        <div className="chart-box tall" ref={box}>
          {tip && (
            <div className="chart-tip" style={{ left: Math.min(tip.x + 16, (box.current?.clientWidth || 600) - 200), top: 8 }}>
              <div className="faint">{tip.label}{tip.session === "extended" ? " · ext." : ""}</div>
              <div className="row"><span className="muted">Close</span><b className="num">{price(tip.c)}</b></div>
              <div className="row"><span className="muted">O / H / L</span><span className="num">{price(tip.o)} / {price(tip.h)} / {price(tip.l)}</span></div>
              <div className="row"><span className="muted">vs. start</span><span className={`num ${tone(tip.change)}`}>{pct(tip.change)}</span></div>
              {avgCost ? <div className="row"><span className="muted">vs. avg cost</span><span className={`num ${tone(tip.c - avgCost)}`}>{pct((tip.c / avgCost - 1) * 100)}</span></div> : null}
              <div className="row"><span className="muted">Volume</span><span className="num">{new Intl.NumberFormat("en-US", { notation: "compact" }).format(tip.v)}</span></div>
            </div>
          )}
          {error && <div className="empty">Chart unavailable: {error}</div>}
          {data && !data.points.length && <div className="empty">No price history for this range yet.</div>}
        </div>
        {summary && <div className="faint" style={{ fontSize: "0.85em", display: "flex", gap: 18, padding: "4px 6px 0" }}><span>Range high <b className="num">{price(summary.high)}</b></span><span>Range low <b className="num">{price(summary.low)}</b></span>{data?.intraday && <span>Times in US/Eastern · faded line = extended hours</span>}</div>}
      </div>
    </div>
  );
}

// ───────────────────────────── portfolio chart ─────────────────────────────

type PortfolioHistory = {
  intraday: boolean;
  points: Array<{ date?: string; value?: number; cost?: number; pnl?: number; pnlPct?: number; dayChange?: number; ts?: number; market_value?: number; cost_basis?: number; unrealized?: number }>;
  missing?: string[];
  stats?: { maxDrawdownPts: number; drawdownFrom: string; drawdownTo: string; bestDay: { date: string; change: number }; worstDay: { date: string; change: number }; upDays: number; downDays: number } | null;
};

export const PORTFOLIO_RANGES = ["1D", "1M", "3M", "6M", "YTD", "1Y", "ALL"] as const;
export type PortfolioRange = typeof PORTFOLIO_RANGES[number];

export function usePortfolioHistory(range: PortfolioRange, refreshKey: unknown) {
  const [data, setData] = useState<PortfolioHistory | null>(null);
  useEffect(() => {
    let cancelled = false;
    api<PortfolioHistory>(`/api/portfolio/history?range=${range}`).then(result => { if (!cancelled) setData(result); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [range, refreshKey]);
  return data;
}

export function PortfolioChart({ data, theme, mode, height = "chart-box" }: { data: PortfolioHistory | null; theme: string; mode: "value" | "pnl"; height?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<{ x: number; label: string; value: number; cost: number; pnl: number; pnlPct: number; day?: number } | null>(null);

  const rows = useMemo(() => (data?.points || []).map(point => data!.intraday
    ? { t: Math.floor(point.ts! / 1000) as UTCTimestamp as Time, value: point.market_value!, cost: point.cost_basis!, pnl: point.unrealized!, pnlPct: point.cost_basis ? (point.unrealized! / point.cost_basis!) * 100 : 0, day: undefined }
    : { t: point.date as Time, value: point.value!, cost: point.cost!, pnl: point.pnl!, pnlPct: point.pnlPct!, day: point.dayChange }), [data]);

  useEffect(() => {
    if (!box.current || !rows.length) return;
    const chart = baseChart(box.current, Boolean(data?.intraday));
    chart.applyOptions({ rightPriceScale: { scaleMargins: { top: 0.1, bottom: 0.08 } }, localization: { priceFormatter: (value: number) => (mode === "pnl" ? `${value.toFixed(1)}%` : `$${Math.round(value).toLocaleString("en-US")}`) } });
    const accent = css("--accent");
    if (mode === "value") {
      const value = chart.addSeries(AreaSeries, { lineColor: accent, lineWidth: 2, topColor: `${accent}40`, bottomColor: `${accent}00`, priceLineVisible: false, title: "" });
      value.setData(rows.map(row => ({ time: row.t, value: row.value })));
      const cost = chart.addSeries(LineSeries, { color: css("--text-3"), lineWidth: 2, lineStyle: LineStyle.Dashed, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false });
      cost.setData(rows.map(row => ({ time: row.t, value: row.cost })));
    } else {
      const series = chart.addSeries(AreaSeries, { lineWidth: 2, priceLineVisible: false, lineColor: css("--up"), topColor: `${css("--up")}30`, bottomColor: `${css("--up")}00` });
      // colour by sign: green above 0, red below (per-point colours)
      series.setData(rows.map(row => ({ time: row.t, value: row.pnlPct, lineColor: row.pnlPct >= 0 ? css("--up") : css("--down"), topColor: row.pnlPct >= 0 ? `${css("--up")}30` : `${css("--down")}10`, bottomColor: row.pnlPct >= 0 ? `${css("--up")}00` : `${css("--down")}30` })));
      series.createPriceLine({ price: 0, color: css("--text-3"), lineWidth: 1, lineStyle: LineStyle.Solid, axisLabelVisible: false, title: "" });
    }
    chart.timeScale().fitContent();
    chart.subscribeCrosshairMove(param => {
      if (!param.point || param.time === undefined) { setTip(null); return; }
      const row = rows.find(entry => entry.t === param.time);
      if (!row) { setTip(null); return; }
      setTip({ x: param.point.x, label: timeLabel(param.time, Boolean(data?.intraday)), value: row.value, cost: row.cost, pnl: row.pnl, pnlPct: row.pnlPct, day: row.day });
    });
    return () => chart.remove();
  }, [rows, theme, mode, data?.intraday]);

  return (
    <div className={height} ref={box}>
      {tip && (
        <div className="chart-tip" style={{ left: Math.min(tip.x + 16, (box.current?.clientWidth || 600) - 210), top: 8 }}>
          <div className="faint">{tip.label}</div>
          <div className="row"><span className="muted">Market value</span><b className="num">{money(tip.value, 0)}</b></div>
          <div className="row"><span className="muted">Cost basis</span><span className="num">{money(tip.cost, 0)}</span></div>
          <div className="row"><span className="muted">Unrealized</span><span className={`num ${tone(tip.pnl)}`}>{signedMoney(tip.pnl, 0)} ({pct(tip.pnlPct)})</span></div>
          {tip.day !== undefined && <div className="row"><span className="muted">Day</span><span className={`num ${tone(tip.day)}`}>{signedMoney(tip.day, 0)}</span></div>}
        </div>
      )}
      {data && !rows.length && <div className="empty">{data.intraday ? "Intraday snapshots appear here once the market is active (every 5 minutes)." : "No history yet — import holdings and wait for daily bars to sync."}</div>}
    </div>
  );
}
