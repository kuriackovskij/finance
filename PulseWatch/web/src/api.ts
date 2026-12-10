import { useEffect, useRef, useState } from "react";
import type { AppState } from "../../server/state.ts";
import type { JobView, AnalysisView } from "../../server/ai/jobs.ts";

export type { AppState, JobView, AnalysisView };
export type Item = AppState["items"][number];

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init;
  const response = await fetch(path, {
    ...rest,
    credentials: "same-origin",
    headers: { ...(json !== undefined ? { "Content-Type": "application/json" } : {}), ...(rest.headers || {}) },
    body: json !== undefined ? JSON.stringify(json) : rest.body,
  });
  if (response.status === 204) return undefined as T;
  const text = await response.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : undefined;
  if (!response.ok) throw new ApiError(response.status, (data && typeof data === "object" && "error" in data ? String((data as { error: string }).error) : response.statusText) || "Request failed");
  return data as T;
}

export type LiveAlert = { id: number; symbol: string; kind: "above" | "below"; threshold: number; price: number; createdAt: number };

/** Live state over Server-Sent Events with automatic reconnect + polling fallback. */
export function useLiveState(enabled: boolean, onAlert: (alert: LiveAlert) => void, onJob: (job: JobView) => void) {
  const [state, setState] = useState<AppState | null>(null);
  const [connected, setConnected] = useState(false);
  const handlers = useRef({ onAlert, onJob });
  handlers.current = { onAlert, onJob };

  useEffect(() => {
    if (!enabled) return;
    let source: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;
    let closed = false;
    let lastMessageAt = Date.now();
    const connect = () => {
      source = new EventSource("/api/stream");
      lastMessageAt = Date.now();
      source.addEventListener("state", event => { lastMessageAt = Date.now(); setState(JSON.parse((event as MessageEvent).data)); setConnected(true); });
      source.addEventListener("ping", () => { lastMessageAt = Date.now(); setConnected(true); });
      source.addEventListener("alert", event => handlers.current.onAlert(JSON.parse((event as MessageEvent).data)));
      source.addEventListener("job", event => handlers.current.onJob(JSON.parse((event as MessageEvent).data)));
      source.onerror = () => {
        setConnected(false);
        source?.close();
        if (!closed) retry = setTimeout(connect, 4000);
      };
    };
    connect();
    // Watchdog: the server pings every 20 s. Silence for 50 s means a dead/half-open connection → reconnect.
    const watchdog = setInterval(() => {
      if (closed || Date.now() - lastMessageAt < 50_000) return;
      setConnected(false);
      source?.close();
      if (retry) clearTimeout(retry);
      connect();
    }, 5_000);
    // Belt and braces: if SSE is blocked by a proxy we still refresh every 30 s
    poll = setInterval(() => { if (!closed && source?.readyState !== EventSource.OPEN) api<AppState>("/api/state").then(setState).catch(() => undefined); }, 30_000);
    return () => { closed = true; source?.close(); if (retry) clearTimeout(retry); if (poll) clearInterval(poll); clearInterval(watchdog); };
  }, [enabled]);

  return { state, connected, setState };
}

// ───────────── UI preferences: stored on the server (survive re-creating the app and switching browsers) ─────────────

const pendingPrefs: Record<string, unknown> = {};
let prefsTimer: ReturnType<typeof setTimeout> | null = null;
let prefsReady = false;

function savePref(key: string, value: unknown) {
  if (!prefsReady) return;
  pendingPrefs[key] = value;
  if (prefsTimer) clearTimeout(prefsTimer);
  prefsTimer = setTimeout(() => {
    const batch = { ...pendingPrefs };
    for (const k of Object.keys(pendingPrefs)) delete pendingPrefs[k];
    api("/api/prefs", { method: "PUT", json: batch }).catch(() => Object.assign(pendingPrefs, batch, pendingPrefs)); // retry with the next change
  }, 600);
}

/**
 * Loads server-side preferences into localStorage before the UI renders (server wins).
 * First run against an empty server uploads this browser's existing preferences, so nothing resets.
 */
export async function hydratePrefs() {
  try {
    const server = await api<Record<string, unknown>>("/api/prefs");
    if (Object.keys(server).length) {
      for (const [key, value] of Object.entries(server)) localStorage.setItem(key, JSON.stringify(value));
    } else {
      const local: Record<string, unknown> = {};
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i)!;
        if (!key.startsWith("pw.") || key === "pw.theme" || key === "pw.density") continue; // those two mirror pw.themeChoice / pw.densityChoice
        try { local[key] = JSON.parse(localStorage.getItem(key)!); } catch { /* skip */ }
      }
      if (Object.keys(local).length) await api("/api/prefs", { method: "PUT", json: local });
    }
  } catch { /* offline or old server: fall back to this browser's localStorage */ }
  prefsReady = true;
}

export function usePersistentState<T>(key: string, initial: T) {
  const [value, setValue] = useState<T>(() => {
    try { const raw = localStorage.getItem(key); return raw === null ? initial : JSON.parse(raw) as T; } catch { return initial; }
  });
  const first = useRef(true);
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
    if (first.current) { first.current = false; return; }
    savePref(key, value);
  }, [key, value]);
  return [value, setValue] as const;
}
