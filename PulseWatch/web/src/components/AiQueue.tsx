import { useEffect, useRef, useState } from "react";
import { api, type JobView } from "../api.ts";
import { ago } from "../format.ts";
import { Icon } from "./ui.tsx";

type Notify = (text: string, kind?: "error" | "success" | "ai") => void;

/**
 * Subtle top-bar chip showing what is waiting for the AI agent. Opens a popover listing every open job with its
 * remaining symbols; symbols can be removed one by one (or the whole job cancelled). Symbols disappear on their own
 * as the agent posts each result.
 */
export function AiQueue({ jobs, agentLastSeen, agentName, onOpen, onChanged, notify }: {
  jobs: JobView[]; agentLastSeen: number | null; agentName: string | null; onOpen: (symbol: string) => void; onChanged: () => void; notify: Notify;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => { if (!ref.current?.contains(event.target as Node)) setOpen(false); };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown); window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); window.removeEventListener("keydown", onKey); };
  }, [open]);

  const active = jobs.filter(job => job.status === "pending" || job.status === "in_progress").sort((a, b) => a.id - b.id);
  const remainingOf = (job: JobView) => job.symbols.filter(symbol => !job.progress.completedSymbols.includes(symbol));
  const waiting = active.reduce((sum, job) => sum + remainingOf(job).length, 0);
  const working = active.some(job => job.status === "in_progress");
  const portfolioPending = active.some(job => job.progress.portfolioRequired && !job.progress.portfolioDone);

  const removeSymbol = async (job: JobView, symbol: string) => {
    setBusy(`${job.id}:${symbol}`);
    try {
      const updated = await api<JobView>(`/api/ai/jobs/${job.id}/symbols/${encodeURIComponent(symbol)}`, { method: "DELETE" });
      if (updated.status === "cancelled") notify(`Job #${job.id} cancelled — no symbols left`, "ai");
      onChanged();
    } catch (err) { notify((err as Error).message, "error"); }
    finally { setBusy(null); }
  };
  const cancelJob = async (job: JobView) => {
    if (!confirm(`Cancel AInalyze job #${job.id} (${remainingOf(job).length} symbols waiting)?`)) return;
    setBusy(`job:${job.id}`);
    try { await api(`/api/ai/jobs/${job.id}`, { method: "DELETE" }); onChanged(); }
    catch (err) { notify((err as Error).message, "error"); }
    finally { setBusy(null); }
  };

  const agentFresh = agentLastSeen && Date.now() - agentLastSeen < 10 * 60_000;
  return (
    <div className="aiq" ref={ref}>
      <button className={`aiq-chip${active.length ? " has" : ""}${working ? " working" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open}
        title={active.length ? `${waiting} symbol${waiting === 1 ? "" : "s"} waiting for the AI agent` : "AI queue is empty"}>
        <Icon name="layers" size={14} />
        <span>Queue</span>
        <b className="num">{waiting}</b>
        {working && <span className="aiq-spin" aria-label="Agent working" />}
      </button>
      {open && (
        <div className="aiq-pop" role="dialog" aria-label="AI analysis queue">
          <div className="aiq-head">
            <div>
              <div style={{ fontWeight: 650 }}>AInalyze queue</div>
              <div className="faint" style={{ fontSize: "0.84em" }}>
                <span className={`aiq-agent ${agentFresh ? "on" : ""}`} /> {agentName && agentLastSeen ? agentName : "Agent"} {agentLastSeen ? `last seen ${ago(agentLastSeen)}` : "has not connected yet"}
              </div>
            </div>
            <span className="pill ai" style={{ height: 22 }}>{waiting} waiting{portfolioPending ? " + portfolio" : ""}</span>
          </div>
          {!active.length && <div className="aiq-empty">Nothing queued. Use <b>AInalyze all</b>, or tick rows and click <b>Selected</b> in the AInalyze box.</div>}
          <div className="aiq-list">
            {active.map(job => {
              const remaining = remainingOf(job);
              const pctDone = job.progress.total ? (job.progress.done / job.progress.total) * 100 : 0;
              return (
                <div key={job.id} className="aiq-job">
                  <div className="aiq-job-head">
                    <span className={`aiq-status ${job.status}`}>{job.status === "in_progress" ? "Researching" : "Waiting"}</span>
                    <span className="faint">#{job.id} · {job.scope === "all" ? "all symbols" : "selected"} · {job.status === "in_progress" ? `${job.agent || "agent"} · ${ago(job.activityAt || job.claimedAt)}` : `queued ${ago(job.createdAt)}`}</span>
                    <div style={{ flex: 1 }} />
                    <button className="btn sm ghost" onClick={() => cancelJob(job)} disabled={busy === `job:${job.id}`}>Cancel job</button>
                  </div>
                  <div className="aiq-progress" title={`${job.progress.done} of ${job.progress.total} done`}><span style={{ width: `${pctDone}%` }} /></div>
                  <div className="aiq-meta faint">
                    {job.progress.done}/{job.progress.total} done{job.progress.portfolioRequired ? ` · portfolio review ${job.progress.portfolioDone ? "done" : "after symbols"}` : ""}
                  </div>
                  <div className="aiq-chips">
                    {remaining.map(symbol => (
                      <span key={symbol} className={`aiq-sym${busy === `${job.id}:${symbol}` ? " busy" : ""}`}>
                        <button className="aiq-sym-name" onClick={() => { setOpen(false); onOpen(symbol); }} title={`Open ${symbol}`}>{symbol}</button>
                        <button className="aiq-sym-x" onClick={() => removeSymbol(job, symbol)} disabled={Boolean(busy)} aria-label={`Remove ${symbol} from the queue`} title="Remove from queue">
                          <Icon name="x" size={11} />
                        </button>
                      </span>
                    ))}
                    {!remaining.length && <span className="faint" style={{ fontSize: "0.86em" }}>All symbols done — waiting for the portfolio review.</span>}
                  </div>
                </div>
              );
            })}
          </div>
          {active.some(job => job.status === "in_progress") && (
            <div className="aiq-foot faint">The agent re-checks the queue before each symbol. A symbol it is already researching can't be stopped — its result is discarded.</div>
          )}
        </div>
      )}
    </div>
  );
}
