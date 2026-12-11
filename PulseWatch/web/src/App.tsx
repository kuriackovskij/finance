import { useCallback, useEffect, useState } from "react";
import { api, hydratePrefs, useLiveState, usePersistentState, type JobView, type LiveAlert } from "./api.ts";
import { price } from "./format.ts";
import { Icon } from "./components/ui.tsx";
import { Kpis, MarketStatus, Sidebar, TopStats } from "./components/Dashboard.tsx";
import { HoldingsTable } from "./components/HoldingsTable.tsx";
import { SymbolDrawer } from "./components/SymbolDrawer.tsx";
import { TransactionDialog } from "./components/TransactionEditor.tsx";
import { AddSymbol, ExportMspDialog, ImportDialog, SettingsDialog } from "./components/Dialogs.tsx";
import { AiView, AnalyticsView } from "./components/Views.tsx";
import { AiQueue } from "./components/AiQueue.tsx";
import { CashDialog } from "./components/Cash.tsx";

type Toast = { id: number; text: string; kind?: "error" | "success" | "ai" };
type Page = "dashboard" | "analytics" | "ai";

export default function App() {
  const [session, setSession] = useState<{ passwordProtected: boolean; authenticated: boolean } | null>(null);
  useEffect(() => { api<{ passwordProtected: boolean; authenticated: boolean }>("/api/session").then(setSession).catch(() => setSession({ passwordProtected: false, authenticated: true })); }, []);
  if (!session) return null;
  if (!session.authenticated) return <Login onDone={() => setSession({ ...session, authenticated: true })} />;
  return <Hydrated />;
}

/** Waits for server-side UI preferences (max ~2 s) so the first render already uses them. */
function Hydrated() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const fallback = setTimeout(() => setReady(true), 2000);
    void hydratePrefs().finally(() => { clearTimeout(fallback); setReady(true); });
    return () => clearTimeout(fallback);
  }, []);
  return ready ? <Main /> : null;
}

function Login({ onDone }: { onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const submit = async () => {
    try { await api("/api/login", { method: "POST", json: { password } }); onDone(); }
    catch (err) { setError((err as Error).message); }
  };
  return (
    <div className="login">
      <form className="card" onSubmit={event => { event.preventDefault(); void submit(); }}>
        <div className="brand"><span className="brand-mark"><Icon name="pulse" size={18} /></span> PulseWatch</div>
        <input className="input" type="password" placeholder="Password" autoFocus value={password} onChange={event => setPassword(event.target.value)} />
        {error && <div className="down">{error}</div>}
        <button className="btn primary" type="submit">Unlock</button>
      </form>
    </div>
  );
}

function Main() {
  const [theme, setTheme] = usePersistentState<string>("pw.themeChoice", document.documentElement.dataset.theme || "dark");
  const [density, setDensity] = usePersistentState<string>("pw.densityChoice", "comfortable");
  const [page, setPage] = usePersistentState<Page>("pw.page", "dashboard");
  const [openSymbol, setOpenSymbol] = useState<string | null>(null);
  const [editSymbol, setEditSymbol] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<"import" | "export" | "settings" | "cash" | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [jobs, setJobs] = useState<JobView[]>([]);
  const [agentLastSeen, setAgentLastSeen] = useState<number | null>(null);
  const [agentName, setAgentName] = useState<string | null>(null);

  useEffect(() => { document.documentElement.dataset.theme = theme; localStorage.setItem("pw.theme", theme); }, [theme]);
  useEffect(() => { document.documentElement.dataset.density = density; localStorage.setItem("pw.density", density); }, [density]);

  const notify = useCallback((text: string, kind?: Toast["kind"]) => {
    const id = Date.now() + Math.random();
    setToasts(current => [...current.slice(-3), { id, text, kind }]);
    setTimeout(() => setToasts(current => current.filter(toast => toast.id !== id)), kind === "error" ? 8000 : 5000);
  }, []);

  const loadJobs = useCallback(() => api<{ jobs: JobView[]; agentLastSeen: number | null; agentName: string | null }>("/api/ai/jobs").then(result => { setJobs(result.jobs); setAgentLastSeen(result.agentLastSeen); setAgentName(result.agentName); }).catch(() => undefined), []);
  useEffect(() => { void loadJobs(); const id = setInterval(loadJobs, 60_000); return () => clearInterval(id); }, [loadJobs]);

  const onAlert = useCallback((alert: LiveAlert) => {
    const text = `${alert.symbol} is ${alert.kind} ${price(alert.threshold)} — now ${price(alert.price)}`;
    notify(`🔔 ${text}`, alert.kind === "above" ? "success" : "error");
    if ("Notification" in window && Notification.permission === "granted") new Notification(`PulseWatch · ${alert.symbol}`, { body: text, icon: "/favicon.png" });
  }, [notify]);
  const onJob = useCallback((job: JobView) => {
    setJobs(current => [job, ...current.filter(entry => entry.id !== job.id)].sort((a, b) => b.id - a.id));
    if (job.status === "completed") notify(`AInalyze job #${job.id} finished — ${job.progress.done} symbols updated`, "ai");
    if (job.status === "failed") notify(`AInalyze job #${job.id} failed: ${job.error}`, "error");
    void loadJobs();
  }, [notify, loadJobs]);

  const { state, connected } = useLiveState(true, onAlert, onJob);

  useEffect(() => {
    if ("Notification" in window && Notification.permission === "default" && state?.items.some(item => item.alertAbove || item.alertBelow)) void Notification.requestPermission();
  }, [state?.items.length]);

  // drop selections that no longer exist
  useEffect(() => {
    if (!state) return;
    const symbols = new Set(state.items.map(item => item.symbol));
    if ([...selected].some(symbol => !symbols.has(symbol))) setSelected(new Set([...selected].filter(symbol => symbols.has(symbol))));
  }, [state?.items]);

  const analyze = async (symbols?: string[]) => {
    try {
      const job = await api<JobView>("/api/ai/jobs", { method: "POST", json: symbols?.length ? { symbols } : {} });
      notify(`AInalyze job #${job.id} queued for ${job.symbols.length} symbol${job.symbols.length === 1 ? "" : "s"}. Your agent will pick it up on its next check.`, "ai");
      // untick what was just queued (functional update: the selection may have changed while the request ran)
      const queued = new Set(job.symbols);
      setSelected(current => (current.size ? new Set([...current].filter(symbol => !queued.has(symbol))) : current));
      void loadJobs();
    } catch (err) { notify((err as Error).message, "error"); }
  };
  const cancelJob = async (id: number) => { await api(`/api/ai/jobs/${id}`, { method: "DELETE" }).catch(err => notify(err.message, "error")); void loadJobs(); };

  const openItem = state?.items.find(item => item.symbol === openSymbol) || null;
  const editItem = state?.items.find(item => item.symbol === editSymbol) || null;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="brand-mark"><Icon name="pulse" size={18} /></span>PulseWatch<small>v2</small></div>
        <nav className="nav">
          <button className={page === "dashboard" ? "active" : ""} onClick={() => setPage("dashboard")}><Icon name="grid" size={15} /> Portfolio</button>
          <button className={page === "analytics" ? "active" : ""} onClick={() => setPage("analytics")}><Icon name="chart" size={15} /> Analytics</button>
          <button className={page === "ai" ? "active" : ""} onClick={() => setPage("ai")}><Icon name="sparkles" size={15} /> AI research{state && state.openJobs > 0 ? <span className="pill ai" style={{ height: 18, padding: "0 6px" }}>{state.openJobs}</span> : null}</button>
        </nav>
        {state && <MarketStatus state={state} connected={connected} />}
        {state && <TopStats state={state} onShowAi={() => setPage("ai")} onOpen={setOpenSymbol} />}
        <div className="topbar-spacer" />
        <AddSymbol onOpen={setOpenSymbol} notify={notify} />
        <div className="top-actions">
          <button className="btn" onClick={() => setDialog("import")}><Icon name="upload" size={15} /> Import CSV</button>
          <AiQueue jobs={jobs} agentLastSeen={agentLastSeen} agentName={agentName} onOpen={setOpenSymbol} onChanged={loadJobs} notify={notify} />
          <button className="btn icon ghost" onClick={() => setTheme(theme === "dark" ? "light" : "dark")} aria-label="Toggle theme"><Icon name={theme === "dark" ? "sun" : "moon"} /></button>
          <button className="btn icon ghost" onClick={() => setDialog("settings")} aria-label="Settings"><Icon name="settings" /></button>
        </div>
      </header>

      {!connected && state && <div className="notice warn" style={{ margin: "12px 28px 0" }}>Live connection lost — reconnecting… (values may be stale)</div>}
      {state && !state.storage.persistent && (
        <div className="notice danger" style={{ margin: "12px 28px 0" }}>
          <b>Your data is not on persistent storage.</b> {state.storage.detail} Use the <code>./data</code> folder mount from docker-compose.yml, then restore from Settings → Data if needed.
        </div>
      )}

      <main className="page">
        {!state && <div className="stack"><div className="skeleton" style={{ height: 140 }} /><div className="skeleton" style={{ height: 520 }} /></div>}
        {state && page === "dashboard" && (
          <div className="dash-grid">
            <div className="stack">
              <Kpis state={state} theme={theme} onCash={() => setDialog("cash")} />
              <HoldingsTable state={state} selected={selected} setSelected={setSelected} onOpen={setOpenSymbol} onEdit={setEditSymbol} onCash={() => setDialog("cash")} />
            </div>
            <Sidebar state={state} jobs={jobs} agentLastSeen={agentLastSeen} agentName={agentName} selected={selected} onAnalyze={analyze} onOpen={setOpenSymbol} onCancelJob={cancelJob} onShowAi={() => setPage("ai")} />
          </div>
        )}
        {state && page === "analytics" && <AnalyticsView state={state} theme={theme} onOpen={setOpenSymbol} />}
        {state && page === "ai" && <AiView state={state} jobs={jobs} agentLastSeen={agentLastSeen} agentName={agentName} onOpen={setOpenSymbol} onAnalyze={analyze} onCancelJob={cancelJob} />}
        <footer className="faint" style={{ fontSize: "0.8em", textAlign: "center", paddingTop: 10 }}>
          PulseWatch · quotes via Alpaca IEX / TradingView (may be delayed) · logos via TradingView · AI research is educational, not financial advice
        </footer>
      </main>

      {editItem && <TransactionDialog key={editItem.symbol} item={editItem} notify={notify} onClose={() => setEditSymbol(null)} />}
      {openItem && state && <SymbolDrawer item={openItem} state={state} theme={theme} onClose={() => setOpenSymbol(null)} onAnalyze={analyze} notify={notify} />}
      {dialog === "import" && <ImportDialog onClose={() => setDialog(null)} notify={notify} onExport={() => setDialog("export")} />}
      {dialog === "export" && state && <ExportMspDialog onClose={() => setDialog(null)} symbolCount={state.items.length} watchCount={state.summary.watching} />}
      {dialog === "cash" && <CashDialog onClose={() => setDialog(null)} notify={notify} onOpenSymbol={symbol => { setDialog(null); setOpenSymbol(symbol); }} />}
      {dialog === "settings" && <SettingsDialog onClose={() => setDialog(null)} notify={notify} density={density} setDensity={setDensity} />}

      <div className="toasts" aria-live="polite">
        {toasts.map(toast => (
          <div key={toast.id} className={`toast ${toast.kind || ""}`}>
            <span style={{ flex: 1 }}>{toast.text}</span>
            <button className="btn icon sm ghost" onClick={() => setToasts(current => current.filter(entry => entry.id !== toast.id))} aria-label="Dismiss"><Icon name="x" size={14} /></button>
          </div>
        ))}
      </div>
    </div>
  );
}
