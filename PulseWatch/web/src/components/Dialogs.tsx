import { useEffect, useRef, useState } from "react";
import { api } from "../api.ts";
import { ago, dateTime, price, shares } from "../format.ts";
import { Dialog, Icon, InfoTip } from "./ui.tsx";

type Notify = (text: string, kind?: "error" | "success" | "ai") => void;

// ───────────────────────────── CSV import ─────────────────────────────

type Preview = {
  mode: "merge" | "rebuild"; keepWatchOnly: boolean; portfolios: string[]; warnings: string[];
  totals: { symbols: number; transactions: number; holdings: number; watchOnly: number };
  counts: Record<"new" | "updated" | "unchanged" | "removed" | "kept", number>;
  rows: Array<{ symbol: string; name: string; status: string; before: { shares: number; avgCost: number } | null; after: { shares: number; avgCost: number } | null }>;
  backup?: string;
};

export function ImportDialog({ onClose, notify, onExport }: { onClose: () => void; notify: Notify; onExport?: () => void }) {
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [mode, setMode] = useState<"merge" | "rebuild">("merge");
  const [keepWatchOnly, setKeepWatchOnly] = useState(true);
  const [portfolio, setPortfolio] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  const read = (f: File) => { const reader = new FileReader(); reader.onload = () => setFile({ name: f.name, text: String(reader.result) }); reader.readAsText(f); };

  useEffect(() => {
    if (!file) return;
    setError(null);
    api<Preview>("/api/import/preview", { method: "POST", json: { csv: file.text, mode, keepWatchOnly, portfolio } })
      .then(setPreview).catch(err => { setPreview(null); setError(err.message); });
  }, [file, mode, keepWatchOnly, portfolio]);

  const apply = async () => {
    if (!file) return;
    if (mode === "rebuild" && !confirm("Rebuild replaces ALL transactions with the CSV. A backup of the database is taken first. Continue?")) return;
    setBusy(true);
    try {
      const result = await api<Preview>("/api/import/apply", { method: "POST", json: { csv: file.text, mode, keepWatchOnly, filename: file.name, portfolio } });
      notify(`Imported ${result.totals.symbols} symbols (${result.counts.new} new, ${result.counts.updated} updated${result.counts.removed ? `, ${result.counts.removed} removed` : ""}). Watching them now.`, "success");
      onClose();
    } catch (err) { setError((err as Error).message); }
    finally { setBusy(false); }
  };

  const statusPill: Record<string, string> = { new: "accent", updated: "warn", removed: "down", unchanged: "", kept: "" };
  return (
    <Dialog title="Import from My Stocks Portfolio" subtitle="Android app → Settings → Backup & export → Export CSV. Symbols in the file are watched automatically." onClose={onClose}
      footer={<>
        {preview ? <span className="muted" style={{ marginRight: "auto" }}>{preview.totals.holdings} holdings · {preview.totals.watchOnly} watch-only after import</span>
          : onExport && <button className="btn ghost" style={{ marginRight: "auto" }} onClick={onExport}><Icon name="download" size={15} /> Export for My Stocks Portfolio…</button>}
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={!preview || busy} onClick={apply}>{busy ? "Importing…" : mode === "merge" ? "Merge into portfolio" : "Rebuild from CSV"}</button>
      </>}>
      <div className={`dropzone${over ? " over" : ""}`} onClick={() => input.current?.click()}
        onDragOver={event => { event.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={event => { event.preventDefault(); setOver(false); const f = event.dataTransfer.files[0]; if (f) read(f); }}>
        <Icon name="upload" size={26} />
        <div style={{ marginTop: 8 }}>{file ? <><b>{file.name}</b> — click to choose another file</> : <>Drop the exported <b>.csv</b> here or click to browse</>}</div>
        <input ref={input} type="file" accept=".csv,text/csv" hidden onChange={event => { const f = event.target.files?.[0]; if (f) read(f); }} />
      </div>

      <div className="choice">
        <label className={mode === "merge" ? "active" : ""}>
          <input type="radio" checked={mode === "merge"} onChange={() => setMode("merge")} />
          <b>Merge with existing</b>
          <span>Symbols in the CSV overwrite their shares / transactions here. Everything else (extra watch symbols, alerts, notes) stays untouched.</span>
        </label>
        <label className={mode === "rebuild" ? "active" : ""}>
          <input type="radio" checked={mode === "rebuild"} onChange={() => setMode("rebuild")} />
          <b>Rebuild from scratch</b>
          <span>The CSV becomes the new base: all transactions are replaced and symbols not in the file are removed. Research & price history are always kept.</span>
        </label>
      </div>
      <div style={{ display: "flex", gap: 20, alignItems: "center", flexWrap: "wrap" }}>
        {mode === "rebuild" && <label className="check"><input type="checkbox" checked={keepWatchOnly} onChange={event => setKeepWatchOnly(event.target.checked)} /> Keep my watch-only symbols (0 shares) that are not in the CSV</label>}
        {preview && preview.portfolios.length > 1 && (
          <label className="check">Portfolio
            <select className="input" style={{ width: 240, height: 32 }} value={portfolio} onChange={event => setPortfolio(event.target.value)}>
              <option value="">All portfolios combined</option>
              {preview.portfolios.map(name => <option key={name} value={name}>{name}</option>)}
            </select>
          </label>
        )}
      </div>

      {error && <div className="notice warn">{error}</div>}
      {preview && (
        <>
          <div className="stat-row">
            {(["new", "updated", "unchanged", "removed", "kept"] as const).map(key => preview.counts[key] > 0 && <span key={key} className={`pill ${statusPill[key]}`}>{preview.counts[key]} {key}</span>)}
            <span className="pill">{preview.totals.transactions} transactions</span>
          </div>
          {preview.warnings.length > 0 && <div className="notice warn">{preview.warnings.map((warning, i) => <div key={i}>• {warning}</div>)}</div>}
          <div style={{ maxHeight: 340, overflow: "auto", border: "1px solid var(--hairline)", borderRadius: 12 }}>
            <table className="mini-table">
              <thead><tr><th>Symbol</th><th>Name</th><th>Change</th><th className="r">Shares now</th><th className="r">Shares after</th><th className="r">Avg cost after</th></tr></thead>
              <tbody>
                {preview.rows.map(row => (
                  <tr key={row.symbol} style={row.status === "removed" ? { opacity: 0.6, textDecoration: "line-through" } : undefined}>
                    <td><b>{row.symbol}</b></td>
                    <td className="muted" style={{ maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{row.name}</td>
                    <td><span className={`pill ${statusPill[row.status]}`} style={{ height: 20 }}>{row.status}</span></td>
                    <td className="r">{row.before ? shares(row.before.shares) : "—"}</td>
                    <td className="r"><b>{row.after ? (row.after.shares ? shares(row.after.shares) : "watch") : "—"}</b></td>
                    <td className="r">{row.after?.shares ? price(row.after.avgCost) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="faint" style={{ fontSize: "0.86em" }}>A database backup is created automatically before every import (Settings → Backup).</div>
        </>
      )}
    </Dialog>
  );
}

// ───────────────────────────── settings ─────────────────────────────

type Settings = {
  alpaca: { configured: boolean; keyIdLast4: string | null; feed: string; fromEnv: boolean };
  refresh: { regular: number; extended: number; closed: number };
  agent: { token: string; tokenFromEnv: boolean; baseUrl: string; lastSeen: number | null; lastName: string | null; remote: { urls: string[]; certFingerprint: string | null; tlsHostsConfigured: boolean } };
  passwordProtected: boolean; legacyImported: string | null;
};

type StorageInfo = { dataDir: string; kind: string; persistent: boolean; detail: string; source: string | null; dbBytes: number; backups: number; lastBackupAt: number | null };
const STORAGE_LABEL: Record<string, string> = {
  "host-folder": "host folder", "named-volume": "Docker volume", "anonymous-volume": "anonymous Docker volume", "container-layer": "inside the container", "local-disk": "local folder",
};

/** Copy-paste setup for running the watcher + agent on another machine (the usual case). */
type AgentKind = "claude" | "codex" | "hermes" | "custom";
type SetupConfig = {
  url: string; agent: AgentKind; model: string; effort: string; customCmd: string; name: string; installDir: string;
  service: "cron" | "service" | "none"; checkMinutes: number; timeoutMinutes: number; maxAttempts: number; logMaxMb: number;
};
type SetupInfo = { config: SetupConfig; remote: Settings["agent"]["remote"]; agents: Array<{
  id: AgentKind; label: string; install: string; command: string; modelFlag: string;
  effortExample: string; effortLevels: string[]; modelExamples: string; docs: Array<{ label: string; url: string }>;
}> };
type SetupResult = { agentCmd: string; filename: string; script: string; paste: string; link: { command: string; expiresAt: number } | null };

const RUN_MODES: Array<[SetupConfig["service"], string, string]> = [
  ["cron", "Cron job", "A cron entry runs the watcher once per interval: it checks the queue (no AI tokens) and starts the agent only when a job is waiting. Survives reboots, nothing stays running."],
  ["service", "Background service", "The watcher runs permanently (launchd on macOS, systemd --user on Linux) and checks the queue at the interval. Restarts automatically."],
  ["none", "Manual", "Only installs and verifies; you start the watcher yourself (tmux, screen, your own scheduler)."],
];

/**
 * One-step setup of the watcher on the agent machine: pick the agent and options, then copy ONE command (single-use
 * link or base64 paste) or download the script. Everything else (watcher, certificate, token, schedule) is inside.
 */
function RemoteAgentSetup({ notify, copy }: { notify: Notify; copy: (text: string) => void }) {
  const [info, setInfo] = useState<SetupInfo | null>(null);
  const [cfg, setCfg] = useState<SetupConfig | null>(null);
  const [result, setResult] = useState<SetupResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { api<SetupInfo>("/api/setup/agent").then(value => { setInfo(value); setCfg(value.config); }).catch(err => notify((err as Error).message, "error")); }, []);
  useEffect(() => { if (!result?.link) return; const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, [result?.link]);
  if (!info || !cfg) return null;
  const set = (patch: Partial<SetupConfig>) => { setCfg({ ...cfg, ...patch }); setResult(null); };
  const spec = info.agents.find(agent => agent.id === cfg.agent);
  const preview = cfg.agent === "custom" ? cfg.customCmd : spec?.command
    .replace("{model}", cfg.model.trim() ? `${spec.modelFlag} ${cfg.model.trim()} ` : "")
    .replace("{effort}", cfg.effort.trim() ? `${spec.effortExample.replace("LEVEL", cfg.effort.trim().toLowerCase())} ` : "") ?? "";

  const generate = async (kind: "link" | "paste" | "download") => {
    setBusy(true);
    try {
      const value = await api<SetupResult>("/api/setup/agent", { method: "POST", json: { config: cfg, link: kind === "link" } });
      setResult(value);
      if (kind === "link" && value.link) copy(value.link.command);
      if (kind === "paste") copy(value.paste);
      if (kind === "download") {
        const url = URL.createObjectURL(new Blob([value.script], { type: "text/x-shellscript" }));
        const anchor = Object.assign(document.createElement("a"), { href: url, download: value.filename });
        anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
        notify(`Downloaded ${value.filename}: copy it to the agent machine and run  bash ${value.filename}`, "success");
      }
    } catch (err) { notify((err as Error).message, "error"); }
    finally { setBusy(false); }
  };
  const left = result?.link ? Math.max(0, result.link.expiresAt - now) : 0;
  const row = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 } as const;

  return (
    <div className="card card-pad" style={{ display: "grid", gap: 12, background: "var(--surface-2, transparent)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <b>Set up an agent machine</b>
        <InfoTip title="Where things run" text={<>The <b>watcher</b> (pw_watch.py) runs on the <b>agent's machine</b> and starts your agent CLI there when an AInalyze job is queued. Checking the queue is a plain HTTPS call: no AI tokens are used while idle.{"\n\n"}Choose the agent and options, then copy ONE command and run it in a terminal on that machine. It installs the watcher, PulseWatch's certificate, the token and the schedule, verifies everything with --check, and reports what to fix if anything is missing.{"\n\n"}Requirements there: python3, curl and the agent CLI (signed in).</>} />
      </div>
      {!info.remote.tlsHostsConfigured && (
        <div className="notice warn" style={{ fontSize: "0.88em" }}>
          The agent machine must reach PulseWatch by an address the certificate covers. Set <code>PW_TLS_HOSTS</code> in <code>.env</code> to this host's LAN IP or name, run <code>docker compose up -d</code>, and open PulseWatch via that address; it then appears below.
        </div>
      )}
      <div style={row}>
        <label className="field">PulseWatch address (as the agent machine reaches it)
          <input className="input" list="pw-setup-urls" value={cfg.url} onChange={event => set({ url: event.target.value })} placeholder="https://192.168.1.50:8755" />
          <datalist id="pw-setup-urls">{info.remote.urls.map(url => <option key={url} value={url} />)}</datalist>
        </label>
        <label className="field">Agent
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {[...info.agents.map(agent => [agent.id, agent.label] as const), ["custom", "Custom"] as const].map(([id, label]) => (
              <button key={id} className={`btn sm${cfg.agent === id ? " primary" : ""}`} onClick={() => set({ agent: id })}>{label}</button>
            ))}
          </div>
        </label>
      </div>
      {cfg.agent === "custom" ? (
        <label className="field">Agent command (must contain <code>{"{prompt_file}"}</code>)
          <input className="input" value={cfg.customCmd} onChange={event => set({ customCmd: event.target.value })} placeholder={'myagent --task-file {prompt_file}   or   mycli "$(cat {prompt_file})"'} />
        </label>
      ) : (
        <div style={{ display: "grid", gap: 6 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1.4fr 0.8fr 1.4fr", gap: 10 }}>
            <label className="field">Model (blank = the CLI's default)
              <input className="input" value={cfg.model} onChange={event => set({ model: event.target.value })} placeholder={spec?.modelExamples} spellCheck={false} />
            </label>
            <label className="field">Effort (blank = default)
              <input className="input" list={`pw-effort-${cfg.agent}`} value={cfg.effort} onChange={event => set({ effort: event.target.value })} placeholder={spec?.effortLevels.slice(0, 4).join(" / ")} spellCheck={false} />
              <datalist id={`pw-effort-${cfg.agent}`}>{spec?.effortLevels.map(level => <option key={level} value={level} />)}</datalist>
            </label>
            <label className="field">Name shown in PulseWatch (optional)
              <input className="input" value={cfg.name} onChange={event => set({ name: event.target.value })} placeholder={`${spec?.label ?? "agent"}${[cfg.model, cfg.effort && `${cfg.effort} effort`].filter(Boolean).length ? ` (${[cfg.model, cfg.effort && `${cfg.effort} effort`].filter(Boolean).join(", ")})` : ""} via pw-watch`} />
            </label>
          </div>
          {spec && (
            <div className="faint" style={{ fontSize: "0.84em", display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <span>Current model names &amp; effort levels for {spec.label}:</span>
              {spec.docs.map((doc, index) => <span key={doc.url}>{index > 0 && "· "}<a href={doc.url} target="_blank" rel="noreferrer">{doc.label} ↗</a></span>)}
              <span>· effort is passed as <code>{spec.effortExample}</code>; known levels: {spec.effortLevels.join(", ")} (not every model supports every level)</span>
            </div>
          )}
        </div>
      )}
      <div style={row}>
        <label className="field">How to run the watcher
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            {RUN_MODES.map(([id, label, tip]) => <button key={id} title={tip} className={`btn sm${cfg.service === id ? " primary" : ""}`} onClick={() => set({ service: id })}>{label}{id === "cron" ? " (recommended)" : ""}</button>)}
            <InfoTip title="Run modes" text={RUN_MODES.map(([, label, tip]) => `${label}: ${tip}`).join("\n\n")} />
          </div>
        </label>
        <label className="field">Check the AI queue every (minutes)
          <input className="input" type="number" min={1} max={60} value={cfg.checkMinutes} onChange={event => set({ checkMinutes: Number(event.target.value) })} />
          <span className="faint" style={{ fontSize: "0.82em" }}>Default 1. Each check is one tiny HTTPS request; AI tokens are only used when a job is queued.</span>
        </label>
      </div>
      <details>
        <summary className="muted" style={{ cursor: "pointer", fontSize: "0.9em" }}>Advanced</summary>
        <div style={{ display: "grid", gridTemplateColumns: "2fr 1fr 1fr 1fr", gap: 10, marginTop: 10 }}>
          <label className="field">Install folder on the agent machine<input className="input" value={cfg.installDir} onChange={event => set({ installDir: event.target.value })} /></label>
          <label className="field">Job timeout (minutes)<input className="input" type="number" min={5} value={cfg.timeoutMinutes} onChange={event => set({ timeoutMinutes: Number(event.target.value) })} /></label>
          <label className="field">Attempts per job<input className="input" type="number" min={1} max={5} value={cfg.maxAttempts} onChange={event => set({ maxAttempts: Number(event.target.value) })} /></label>
          <label className="field" title="watcher.log is rotated when it reaches this size; 2 older files (watcher.log.1, .2) are kept. With the Linux background service the log goes to journald instead.">Max log size (MB)<input className="input" type="number" min={1} max={500} value={cfg.logMaxMb ?? 5} onChange={event => set({ logMaxMb: Number(event.target.value) })} /></label>
        </div>
      </details>
      <div className="faint" style={{ fontSize: "0.84em" }}>Agent command: <code style={{ wordBreak: "break-all" }}>{preview || "—"}</code>{spec && <> · install: {spec.install}</>}</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button className="btn primary" disabled={busy} onClick={() => generate("link")}><Icon name="copy" size={14} /> Copy one-line command</button>
        <button className="btn" disabled={busy} onClick={() => generate("paste")}><Icon name="copy" size={14} /> Copy as base64 paste</button>
        <button className="btn" disabled={busy} onClick={() => generate("download")}><Icon name="download" size={14} /> Download script</button>
        <InfoTip title="Three ways, same result" text={<><b>One-line command</b>: <code>curl … | bash</code> with a single-use link valid for 15 minutes. curl pins PulseWatch's public key, so it only talks to this PulseWatch.{"\n\n"}<b>Base64 paste</b>: the whole setup (compressed) in one paste; nothing is downloaded, works even if the agent machine can't fetch from PulseWatch yet.{"\n\n"}<b>Download</b>: pulsewatch-agent-setup.sh; copy it over (scp/USB) and run <code>bash pulsewatch-agent-setup.sh</code>.{"\n\n"}All three contain the agent token. Settings here are remembered.</>} />
      </div>
      {result?.link && (
        <div className="notice" style={{ display: "grid", gap: 6 }}>
          <div>{left > 0 ? <>Copied. Paste it into a terminal on the agent machine. Single use, expires in <b>{Math.floor(left / 60000)}:{String(Math.floor(left / 1000) % 60).padStart(2, "0")}</b>.</> : <>This link expired. Generate a new one.</>}</div>
          <pre className="code" style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: 0, fontSize: "0.8em" }}>{result.link.command}</pre>
        </div>
      )}
      {result && !result.link && <div className="faint" style={{ fontSize: "0.84em" }}>{(result.paste.length / 1024).toFixed(1)} KB setup ready. Paste it into a terminal on the agent machine; it decodes, runs and deletes itself.</div>}
      {info.remote.certFingerprint && <div className="faint" style={{ fontSize: "0.8em", wordBreak: "break-all" }}>Certificate SHA-256: <code>{info.remote.certFingerprint}</code></div>}
    </div>
  );
}

export function SettingsDialog({ onClose, notify, density, setDensity }: { onClose: () => void; notify: Notify; density: string; setDensity: (value: string) => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [keyId, setKeyId] = useState(""); const [secret, setSecret] = useState(""); const [feed, setFeed] = useState("iex");
  const [refresh, setRefresh] = useState({ regular: 15, extended: 30, closed: 300 });
  const [reveal, setReveal] = useState(false);
  const [imports, setImports] = useState<Array<{ id: number; mode: string; filename: string; created_at: number; summary: { counts: Record<string, number> } }>>([]);
  const load = () => api<Settings>("/api/settings").then(value => { setSettings(value); setRefresh(value.refresh); setFeed(value.alpaca.feed); });
  const [storage, setStorage] = useState<StorageInfo | null>(null);
  useEffect(() => {
    void load(); api<typeof imports>("/api/import/log").then(setImports).catch(() => undefined);
    api<StorageInfo>("/api/storage").then(setStorage).catch(() => undefined);
  }, []);
  if (!settings) return null;
  const backupNow = async () => {
    try { const result = await api<{ file: string; storage: StorageInfo }>("/api/storage/backup", { method: "POST" }); setStorage(result.storage); notify(`Backup saved: ${result.file}`, "success"); }
    catch (err) { notify((err as Error).message, "error"); }
  };

  const saveAlpaca = async () => {
    try { await api("/api/settings", { method: "POST", json: { alpaca: { keyId, secret, feed } } }); setKeyId(""); setSecret(""); notify("Alpaca connected — real-time regular-session quotes enabled", "success"); void load(); }
    catch (err) { notify((err as Error).message, "error"); }
  };
  const copy = (text: string) => navigator.clipboard?.writeText(text).then(() => notify("Copied", "success")).catch(() => notify("Copy failed — select the text manually", "error"));
  const curl = `curl -k -X POST -H "Authorization: Bearer ${reveal ? settings.agent.token : "<token>"}" ${settings.agent.baseUrl}/poll`;

  return (
    <Dialog title="Settings" onClose={onClose}>
      <section className="card card-pad" style={{ display: "grid", gap: 12 }}>
        <div className="card-title">Market data · Alpaca</div>
        <div className="muted" style={{ lineHeight: 1.55, fontSize: "0.92em" }}>
          Free Alpaca keys give real-time IEX prices for the regular session. PulseWatch fetches <b>all symbols in one batched request</b> per refresh, so 20, 50 or 100 symbols stay well inside the free 200 calls/minute.
          Without keys, PulseWatch still works using TradingView's scanner (15-minute delayed). Pre/after-hours prices, OTC symbols, sector data and earnings dates always come from TradingView.
          Get keys at <a href="https://app.alpaca.markets" target="_blank" rel="noreferrer">app.alpaca.markets</a> → API keys (paper account is fine).
        </div>
        <div className="pill" style={{ justifySelf: "start" }}>{settings.alpaca.configured ? `Connected · key …${settings.alpaca.keyIdLast4} · feed ${settings.alpaca.feed.toUpperCase()}${settings.alpaca.fromEnv ? " · from environment" : ""}` : "Not configured"}</div>
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 130px auto", gap: 10, alignItems: "end" }}>
          <label className="field">API key ID<input className="input" value={keyId} onChange={event => setKeyId(event.target.value)} autoComplete="off" /></label>
          <label className="field">Secret key<input className="input" type="password" value={secret} onChange={event => setSecret(event.target.value)} autoComplete="off" /></label>
          <label className="field">Feed<select className="input" value={feed} onChange={event => setFeed(event.target.value)}><option value="iex">IEX (free)</option><option value="sip">SIP (paid)</option></select></label>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn primary" disabled={!keyId || !secret} onClick={saveAlpaca}>Verify & save</button>
            {settings.alpaca.configured && !settings.alpaca.fromEnv && <button className="btn ghost" onClick={() => api("/api/settings", { method: "POST", json: { alpaca: { clear: true } } }).then(load)}>Remove</button>}
          </div>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr) auto", gap: 10, alignItems: "end" }}>
          <label className="field">Refresh · market open (s)<input className="input" type="number" min={5} value={refresh.regular} onChange={event => setRefresh({ ...refresh, regular: Number(event.target.value) })} /></label>
          <label className="field">Refresh · pre/after-hours (s)<input className="input" type="number" min={10} value={refresh.extended} onChange={event => setRefresh({ ...refresh, extended: Number(event.target.value) })} /></label>
          <label className="field">Refresh · closed (s)<input className="input" type="number" min={60} value={refresh.closed} onChange={event => setRefresh({ ...refresh, closed: Number(event.target.value) })} /></label>
          <button className="btn" onClick={() => api("/api/settings", { method: "POST", json: { refresh } }).then(() => notify("Refresh intervals saved", "success"))}>Save</button>
        </div>
      </section>

      <section className="card card-pad" style={{ display: "grid", gap: 12 }}>
        <div className="card-title" style={{ color: "var(--ai)" }}><Icon name="sparkles" size={15} /> AI agent connection</div>
        <div className="muted" style={{ lineHeight: 1.55, fontSize: "0.92em" }}>
          Your external agent polls PulseWatch, picks up AInalyze jobs, fetches the scripted prompts and posts results back. Full protocol: <code>docs/AGENT_API.md</code> (also <code>GET /api/agent</code>).
          Last contact: <b>{settings.agent.lastSeen ? `${ago(settings.agent.lastSeen)} (${settings.agent.lastName})` : "never"}</b>.
        </div>
        <label className="field">Base URL<div className="code" style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>{settings.agent.baseUrl}<button className="btn icon sm ghost" onClick={() => copy(settings.agent.baseUrl)}><Icon name="copy" size={14} /></button></div></label>
        <label className="field">Bearer token
          <div className="code" style={{ display: "flex", justifyContent: "space-between", gap: 10, alignItems: "center" }}>
            <span>{reveal ? settings.agent.token : "•".repeat(36)}</span>
            <span style={{ display: "flex", gap: 4 }}>
              <button className="btn icon sm ghost" onClick={() => setReveal(!reveal)} aria-label="Reveal"><Icon name="eye" size={14} /></button>
              <button className="btn icon sm ghost" onClick={() => copy(settings.agent.token)} aria-label="Copy"><Icon name="copy" size={14} /></button>
            </span>
          </div>
        </label>
        <label className="field">Quick test<div className="code">{curl}</div></label>
        <RemoteAgentSetup notify={notify} copy={copy} />
        {!settings.agent.tokenFromEnv && <button className="btn sm" style={{ justifySelf: "start" }} onClick={() => confirm("Rotate the token? The agent must be updated.") && api("/api/settings/agent-token/rotate", { method: "POST" }).then(load)}>Rotate token</button>}
      </section>

      <section className="card card-pad" style={{ display: "grid", gap: 12 }}>
        <div className="card-title">Display</div>
        <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
          <span className="muted">Density</span>
          {[["compact", "Compact"], ["comfortable", "Comfortable"], ["large", "Large"]].map(([key, label]) => <button key={key} className={`btn sm${density === key ? " primary" : ""}`} onClick={() => setDensity(key)}>{label}</button>)}
          <span className="faint" style={{ fontSize: "0.86em" }}>Large is recommended for 27–32" screens viewed from a distance.</span>
        </div>
      </section>

      <section className="card card-pad" style={{ display: "grid", gap: 12 }}>
        <div className="card-title">Data & backup <InfoTip title="Where your data lives" text={<>Everything (portfolio, transactions, watchlist, favourites, alerts, AI research, settings, API keys, agent token, UI preferences and the TLS certificate) is stored in one data folder.{"\n\n"}With the default docker-compose.yml that folder is <b>./data</b> next to docker-compose.yml, so re-creating, rebuilding or removing the container keeps it. To move PulseWatch to another machine, copy the whole project folder including ./data.</>} /></div>
        {storage && (
          <div className={`notice${storage.persistent ? "" : " danger"}`} style={{ display: "grid", gap: 4 }}>
            <div><b>{storage.persistent ? "✓ Persistent storage" : "⚠ Not persistent"}</b> · {STORAGE_LABEL[storage.kind]}{storage.source && storage.kind !== "host-folder" ? ` (${storage.source})` : ""}</div>
            <div className="muted">{storage.detail}</div>
            <div className="faint" style={{ fontSize: "0.92em" }}>
              Database {(storage.dbBytes / 1024 / 1024).toFixed(2)} MB · {storage.backups} backup{storage.backups === 1 ? "" : "s"} in <code>{storage.dataDir}/backups</code>
              {storage.lastBackupAt ? ` · last ${ago(storage.lastBackupAt)}` : ""} · automatic daily snapshot (14 kept) + one before every import
            </div>
          </div>
        )}
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <button className="btn" onClick={backupNow}><Icon name="layers" size={15} /> Back up now</button>
          <a className="btn" href="/api/export/backup.sqlite"><Icon name="download" size={15} /> Download database backup</a>
          <a className="btn" href={`/api/export/msp.csv?tz=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`}><Icon name="download" size={15} /> Export for My Stocks Portfolio</a>
          <a className="btn" href="/api/export/positions.csv"><Icon name="download" size={15} /> Export positions CSV</a>
          <button className="btn" onClick={() => api<{ symbols: number; research: number }>("/api/settings/legacy-import", { method: "POST" }).then(result => notify(`Legacy archive: ${result.symbols} symbols, ${result.research} research records re-imported`, "success"))}>Re-import v1 legacy archive</button>
        </div>
        {settings.legacyImported && <div className="faint" style={{ fontSize: "0.86em" }}>PulseWatch v1 history (watchlist, alerts, researched ranges) was migrated on {dateTime(settings.legacyImported)}.</div>}
        {imports.length > 0 && (
          <table className="mini-table">
            <thead><tr><th>Import</th><th>Mode</th><th>File</th><th>Result</th></tr></thead>
            <tbody>{imports.slice(0, 6).map(row => <tr key={row.id}><td>{dateTime(row.created_at)}</td><td>{row.mode}</td><td className="muted">{row.filename}</td><td className="muted">{Object.entries(row.summary.counts).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(", ")}</td></tr>)}</tbody>
          </table>
        )}
        {settings.passwordProtected && <button className="btn sm" style={{ justifySelf: "start" }} onClick={() => api("/api/logout", { method: "POST" }).then(() => location.reload())}><Icon name="logout" size={14} /> Log out</button>}
      </section>
    </Dialog>
  );
}

// ───────────────────────────── add symbol search ─────────────────────────────

type SearchHit = { symbol: string; name: string; exchange: string; type: string; tracked: boolean };

export function AddSymbol({ onOpen, notify }: { onOpen: (symbol: string) => void; notify: Notify }) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "/" && document.activeElement?.tagName !== "INPUT" && document.activeElement?.tagName !== "TEXTAREA") { event.preventDefault(); ref.current?.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const q = query.trim();
    if (!q) { setHits([]); return; }
    const timer = setTimeout(() => api<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`).then(result => {
      const upper = q.toUpperCase();
      const exact = /^[A-Z][A-Z0-9.]{0,9}$/.test(upper) && !result.some(hit => hit.symbol === upper) ? [{ symbol: upper, name: "Add this ticker directly", exchange: "", type: "", tracked: false }] : [];
      setHits([...result, ...exact]); setActive(0);
    }).catch(() => undefined), 220);
    return () => clearTimeout(timer);
  }, [query]);

  const choose = async (hit: SearchHit) => {
    setOpen(false); setQuery("");
    if (hit.tracked) { onOpen(hit.symbol); return; }
    try {
      const result = await api<{ added: string[]; unverified: string[] }>("/api/symbols", { method: "POST", json: { symbol: hit.symbol, name: hit.name === "Add this ticker directly" ? "" : hit.name } });
      notify(result.added.length ? `Watching ${hit.symbol}${result.unverified.length ? " (no quote found yet — check the ticker)" : ""}` : `${hit.symbol} is already tracked`, result.unverified.length ? "error" : "success");
    } catch (err) { notify((err as Error).message, "error"); }
  };

  return (
    <div className="searchbox">
      <span className="icon-left"><Icon name="search" size={16} /></span>
      <input ref={ref} className="input" placeholder="Add or find a symbol…" value={query}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
        onChange={event => { setQuery(event.target.value); setOpen(true); }}
        onKeyDown={event => {
          if (event.key === "ArrowDown") { event.preventDefault(); setActive(Math.min(active + 1, hits.length - 1)); }
          if (event.key === "ArrowUp") { event.preventDefault(); setActive(Math.max(active - 1, 0)); }
          if (event.key === "Enter" && hits[active]) void choose(hits[active]);
          if (event.key === "Escape") { setOpen(false); ref.current?.blur(); }
        }} />
      {!query && <span className="kbd" style={{ position: "absolute", right: 10, top: 9 }}>/</span>}
      {open && hits.length > 0 && (
        <div className="search-results">
          {hits.map((hit, i) => (
            <button key={hit.symbol + i} className={i === active ? "active" : ""} onMouseDown={event => event.preventDefault()} onClick={() => choose(hit)}>
              <b>{hit.symbol}</b>
              <span className="muted" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{hit.name}</span>
              <span className={`pill ${hit.tracked ? "accent" : ""}`} style={{ height: 20 }}>{hit.tracked ? "Open" : <><Icon name="plus" size={12} /> Watch</>}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** PulseWatch → My Stocks Portfolio: same CSV layout as the app's own export, so it can be imported on the phone. */
export function ExportMspDialog({ onClose, symbolCount, watchCount }: { onClose: () => void; symbolCount: number; watchCount: number }) {
  const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const [portfolio, setPortfolio] = useState("");
  const [includeWatch, setIncludeWatch] = useState(true);
  useEffect(() => { api<{ portfolio: string }>("/api/export/msp-info").then(info => setPortfolio(current => current || info.portfolio)).catch(() => undefined); }, []);
  const href = `/api/export/msp.csv?${new URLSearchParams({ tz: browserTz, portfolio, watch: includeWatch ? "1" : "0" })}`;
  return (
    <Dialog narrow title="Export for My Stocks Portfolio" subtitle="Same CSV layout as the Android app's export — import it on the phone to sync PulseWatch → MSP." onClose={onClose}
      footer={<>
        <button className="btn ghost" onClick={onClose}>Cancel</button>
        <a className="btn primary" href={href} onClick={() => setTimeout(onClose, 300)}><Icon name="download" size={15} /> Download CSV</a>
      </>}>
      <label className="field">Portfolio name in My Stocks Portfolio
        <input className="input" value={portfolio} onChange={event => setPortfolio(event.target.value)} placeholder="My own portfolio" />
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
        <input type="checkbox" checked={includeWatch} onChange={event => setIncludeWatch(event.target.checked)} />
        Include {watchCount} watch-only symbol{watchCount === 1 ? "" : "s"} (exported without shares)
      </label>
      <div className="notice" style={{ fontSize: "0.9em", lineHeight: 1.5 }}>
        {includeWatch ? symbolCount : symbolCount - watchCount} symbols with every buy/sell transaction. Dates use your time zone <b>{browserTz}</b> with the correct
        GMT offset per day, exchanges use MSP's codes (NMS, NYQ…), and BRK.B becomes BRK-B — exactly what PulseWatch reads back on import.
      </div>
      <div className="faint" style={{ fontSize: "0.86em" }}>
        On the phone: My Stocks Portfolio → Settings → Backup &amp; export → Import CSV. Make a backup in MSP first in case its import replaces what is already on the phone.
      </div>
    </Dialog>
  );
}
