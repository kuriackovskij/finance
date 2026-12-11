import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { arrow, isNum, pct, RATING_LABEL, signedMoney, tone } from "../format.ts";

// ───────────── icons (inline, 1.6px strokes) ─────────────
const paths: Record<string, ReactNode> = {
  pulse: <path d="M3 12h4l2.5-6 4 12 2.5-6H21" />,
  search: <><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></>,
  upload: <><path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></>,
  download: <><path d="M12 4v12m0 0-4.5-4.5M12 16l4.5-4.5" /><path d="M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></>,
  sparkles: <><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8z" /><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8z" /></>,
  settings: <><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>,
  sun: <><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M2 12h2m16 0h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>,
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />,
  x: <path d="M18 6 6 18M6 6l12 12" />,
  plus: <path d="M12 5v14M5 12h14" />,
  bell: <><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0" /></>,
  trash: <><path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14" /></>,
  link: <><path d="M10 13a5 5 0 0 0 7.1 0l3-3a5 5 0 0 0-7.1-7.1l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.1 0l-3 3a5 5 0 0 0 7.1 7.1l1.7-1.7" /></>,
  edit: <><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4z" /></>,
  chart: <><path d="M3 3v18h18" /><path d="m7 14 4-4 3 3 5-6" /></>,
  grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /></>,
  brain: <><path d="M9.5 3A2.5 2.5 0 0 0 7 5.5v.3A3 3 0 0 0 4.5 9 3 3 0 0 0 5 14.5a3 3 0 0 0 2.5 4.4A2.5 2.5 0 0 0 12 20V5.5A2.5 2.5 0 0 0 9.5 3z" /><path d="M14.5 3A2.5 2.5 0 0 1 17 5.5v.3A3 3 0 0 1 19.5 9a3 3 0 0 1-.5 5.5 3 3 0 0 1-2.5 4.4A2.5 2.5 0 0 1 12 20" /></>,
  star: <path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1 6.2L12 17.3 6.5 20.2l1-6.2L3 9.6l6.2-.9z" />,
  refresh: <><path d="M21 12a9 9 0 1 1-2.6-6.4L21 8" /><path d="M21 3v5h-5" /></>,
  external: <><path d="M14 4h6v6M20 4l-9 9" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></>,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a1 1 0 0 1 1-1h10" /></>,
  eye: <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>,
  wallet: <><path d="M3 7a2 2 0 0 1 2-2h13v4" /><path d="M3 7v11a2 2 0 0 0 2 2h15V9H5a2 2 0 0 1-2-2z" /><circle cx="16" cy="14.5" r="1.2" /></>,
  layers: <><path d="m12 3 9 5-9 5-9-5z" /><path d="m3 13 9 5 9-5" /></>,
  logout: <><path d="M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4" /><path d="M10 17l5-5-5-5M15 12H3" /></>,
  calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M3 10h18M8 3v4M16 3v4" /></>,
};

export function Icon({ name, size = 17, className }: { name: keyof typeof paths | string; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {paths[name] || null}
    </svg>
  );
}

// ───────────── atoms ─────────────

/**
 * Briefly highlights its content green (value went up) or red (went down) whenever `value` changes.
 * Compared at `precision` decimals, so values shown rounded don't flash on invisible changes. Never flashes on mount.
 */
export function Flash({ value, precision = 2, children, className }: { value: number | null | undefined; precision?: number; children: ReactNode; className?: string }) {
  const round = (v: number | null | undefined) => (isNum(v) ? Math.round(v * 10 ** precision) : null);
  const prev = useRef(round(value));
  const [flash, setFlash] = useState<{ dir: "up" | "down"; n: number } | null>(null);
  useEffect(() => {
    const before = prev.current; const now = round(value);
    prev.current = now;
    if (before !== null && now !== null && now !== before) setFlash(current => ({ dir: now > before ? "up" : "down", n: (current?.n ?? 0) + 1 }));
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  // Changing the key restarts the CSS animation even when the same direction repeats
  return <span key={flash?.n ?? 0} className={`flash${flash ? ` flash-${flash.dir}` : ""}${className ? ` ${className}` : ""}`}>{children}</span>;
}
export function Logo({ symbol, src, large }: { symbol: string; src?: string | null; large?: boolean }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [src]);
  return (
    <span className={`logo${large ? " lg" : ""}`}>
      {src && !failed ? <img src={src} alt="" loading="lazy" onError={() => setFailed(true)} /> : symbol.replace(/[^A-Z]/g, "").slice(0, 2)}
    </span>
  );
}

export function Change({ value, percent, money: isMoney, digits }: { value: number | null | undefined; percent?: boolean; money?: boolean; digits?: number }) {
  const t = tone(value);
  return (
    <span className={`chg ${t}`}>
      <span className="ar" aria-hidden>{arrow(value)}</span>
      {percent ? pct(value, digits ?? 2) : isMoney ? signedMoney(value, digits ?? 2) : isNum(value) ? value.toFixed(digits ?? 2) : "—"}
    </span>
  );
}

export function RatingBadge({ rating, legacy }: { rating: string | null | undefined; legacy?: boolean }) {
  if (!rating) return legacy ? <span className="rating legacy" title="Valuation range from PulseWatch v1 research (no rating)">Range only</span> : <span className="faint">—</span>;
  return <span className={`rating ${rating}`}>{RATING_LABEL[rating] || rating}</span>;
}

export function SignalBars({ value }: { value: number }) {
  const bars = [1, 2, 3, 4, 5];
  const dir = value >= 0 ? "up" : "down";
  return (
    <span className="signal" aria-label={`Technical score ${value}`}>
      {bars.map(index => <i key={index} className={Math.abs(value) >= index ? `on ${dir}` : ""} />)}
    </span>
  );
}

export function Range52({ low, high, price, cost }: { low?: number | null; high?: number | null; price?: number | null; cost?: number | null }) {
  if (!isNum(low) || !isNum(high) || !isNum(price) || high <= low) return <span className="faint">—</span>;
  const pos = (value: number) => `${Math.max(0, Math.min(100, ((value - low) / (high - low)) * 100))}%`;
  return (
    <span className="range52">
      <span className="track" />
      {isNum(cost) && cost > 0 && <span className="cost" style={{ left: pos(cost) }} />}
      <span className="mark" style={{ left: pos(price) }} />
    </span>
  );
}

export function Sparkline({ values, width = 110, height = 32, positive }: { values: number[]; width?: number; height?: number; positive?: boolean }) {
  const id = `sp${useId().replace(/:/g, "")}`;
  if (!values || values.length < 2) return <span className="faint">—</span>;
  const min = Math.min(...values); const max = Math.max(...values);
  const span = max - min || 1;
  const step = width / (values.length - 1);
  const pts = values.map((value, index) => `${(index * step).toFixed(1)},${(height - 3 - ((value - min) / span) * (height - 6)).toFixed(1)}`);
  const up = positive ?? values.at(-1)! >= values[0];
  const color = up ? "var(--up)" : "var(--down)";
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden style={{ display: "block" }}>
      <defs>
        <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity="0.22" />
          <stop offset="100%" stopColor={color} stopOpacity="0" />
        </linearGradient>
      </defs>
      <polygon points={`0,${height} ${pts.join(" ")} ${width},${height}`} fill={`url(#${id})`} />
      <polyline points={pts.join(" ")} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

/**
 * Explanation bubble for the small "i" icons. Rendered in a portal with fixed positioning so cards with
 * overflow:hidden or scrolling tables can't clip it. Opens on hover, keyboard focus or click (click pins it, for touch).
 */
export function InfoTip({ text, title, below }: { text: ReactNode; title?: string; below?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<"hover" | "pinned" | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number; up: boolean } | null>(null);
  const place = () => {
    const rect = ref.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 320;
    const left = Math.max(12, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 12));
    const up = !below && rect.top > 220;
    setPos({ left, top: up ? rect.top - 8 : rect.bottom + 8, up });
  };
  useEffect(() => {
    if (!open) return;
    place();
    const close = (event: Event) => { if (event.type === "keydown" ? (event as KeyboardEvent).key === "Escape" : !ref.current?.contains(event.target as Node)) setOpen(null); };
    const reposition = () => place();
    window.addEventListener("keydown", close); document.addEventListener("mousedown", close);
    window.addEventListener("scroll", reposition, true); window.addEventListener("resize", reposition);
    return () => { window.removeEventListener("keydown", close); document.removeEventListener("mousedown", close); window.removeEventListener("scroll", reposition, true); window.removeEventListener("resize", reposition); };
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <button ref={ref} type="button" className={`info-i${open ? " on" : ""}`} aria-label={title ? `About ${title}` : "More information"} aria-expanded={Boolean(open)}
        onMouseEnter={() => setOpen(current => current || "hover")} onMouseLeave={() => setOpen(current => (current === "hover" ? null : current))}
        onFocus={() => setOpen(current => current || "hover")} onBlur={() => setOpen(current => (current === "hover" ? null : current))}
        onClick={event => { event.stopPropagation(); setOpen(current => (current === "pinned" ? null : "pinned")); }}>i</button>
      {open && pos && createPortal(
        <div className={`infotip${pos.up ? " up" : ""}`} role="tooltip" style={{ left: pos.left, top: pos.top }}>
          {title && <div className="infotip-title">{title}</div>}
          <div className="infotip-body">{text}</div>
        </div>,
        document.body,
      )}
    </>
  );
}

export function Seg<T extends string>({ value, options, onChange }: { value: T; options: Array<T | [T, string]>; onChange: (value: T) => void }) {
  return (
    <div className="seg" role="tablist">
      {options.map(option => {
        const [key, label] = Array.isArray(option) ? option : [option, option];
        return <button key={key} className={key === value ? "active" : ""} onClick={() => onChange(key)} role="tab" aria-selected={key === value}>{label}</button>;
      })}
    </div>
  );
}

export function Dialog({ title, subtitle, onClose, children, footer, narrow, wide }: { title: ReactNode; subtitle?: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; narrow?: boolean; wide?: boolean }) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <>
      <div className="scrim" onClick={onClose} />
      <div className={`dialog${narrow ? " narrow" : ""}${wide ? " wide" : ""}`} role="dialog" aria-modal>
        <div className="dialog-head">
          <div><h2>{title}</h2>{subtitle && <div className="muted" style={{ marginTop: 4 }}>{subtitle}</div>}</div>
          <button className="btn icon ghost" onClick={onClose} aria-label="Close"><Icon name="x" /></button>
        </div>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </>
  );
}

export function Stat({ label, value, sub, className, tip }: { label: ReactNode; value: ReactNode; sub?: ReactNode; className?: string; tip?: ReactNode }) {
  return (
    <div className="stat">
      <div className="l">{label}{tip && <InfoTip title={typeof label === "string" ? label : undefined} text={tip} />}</div>
      <div className={`v ${className || ""}`}>{value}</div>{sub && <div className="s">{sub}</div>}
    </div>
  );
}
