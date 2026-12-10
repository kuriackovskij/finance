# PulseWatch Agent API (AInalyze protocol)

PulseWatch never calls an LLM itself. When you press **AInalyze all** or **AInalyze selected**, it creates a *job* (a flag in SQLite).
Any external AI agent that can make HTTPS calls can then pick the job up, fetch the **prompts PulseWatch has scripted**,
do the research and **push structured results back**. Results show up live in the UI.

```
UI button ──► job (pending) ──► agent polls ──► claim ──► prompts ──► research ──► POST results ──► job completed
                                                                     (per symbol, incrementally)      (auto)
```

## Authentication & TLS

* Every `/api/agent/*` call needs `Authorization: Bearer <token>`. The token is in **Settings → AI agent connection**
  (or set it yourself with `PW_AGENT_TOKEN`). Send `X-Agent-Name: my-agent` so the UI can show who is working.
* PulseWatch uses a self-signed certificate. Prefer **trusting it** over disabling verification:
  download `https://<host>:8443/cert.pem` and use `NODE_EXTRA_CA_CERTS=cert.pem` (Node), `REQUESTS_CA_BUNDLE=cert.pem` (Python requests),
  or `curl --cacert cert.pem`. (`curl -k` works for quick tests.)

## Why per-symbol prompts + one portfolio prompt?

Each symbol gets its **own** prompt and should be researched in its own request. Per-symbol research needs live web lookups
(consensus targets, latest quarter, news); stuffing 30 symbols into one request produces shallow, mixed-up results and
overflows context. A **portfolio-level** prompt (only for *AInalyze all*) is run *after* the symbol results are posted, so it can
reason over the fresh ratings (concentration, sector exposure, what to do first). Agents that cannot loop may use `combined`.

## Endpoints

| Method & path | Purpose |
| --- | --- |
| `POST /api/agent/poll` | **Simplest loop.** Claims the oldest pending job and returns its prompt bundle. `204` when there is nothing to do. |
| `GET  /api/agent/jobs/next` | Peek at the oldest pending job without claiming it (`204` if none). |
| `POST /api/agent/jobs/{id}/claim` | Claim a specific job (`409` if another agent holds it). |
| `GET  /api/agent/jobs/{id}/prompt` | Prompt bundle for the symbols **still missing** + portfolio prompt. `?format=text` returns `combined` only. |
| `POST /api/agent/jobs/{id}/results` | Submit `{ "results": [ ... ] }` and/or `{ "portfolio": { ... } }`. Repeatable; returns accepted symbols, errors and `remaining`. |
| `POST /api/agent/jobs/{id}/complete` | Mark done. Happens automatically once every symbol (and, for *all*, the portfolio review) is in. |
| `POST /api/agent/jobs/{id}/fail` | `{ "error": "…" }` — give up; shown in the UI. |
| `POST /api/agent/heartbeat` | `{ "jobId": 12 }` — keeps a long job's lease alive (jobs silent for `PW_JOB_LEASE_MINUTES`, default 45, are re-queued). |
| `GET  /api/agent/schema` | JSON Schemas for symbol and portfolio results. |
| `GET  /api/agent/portfolio` | Read-only snapshot of holdings, quotes, technicals and latest analyses. |
| `POST /api/agent/analyses` | Push an analysis without a job (e.g. your own scheduled research). |

### The queue can change while you work

The user can remove symbols from a job (or cancel it) in the UI's AI queue at any time. Before researching each symbol, re-read
`GET /api/agent/jobs/{id}` and skip symbols no longer in `symbols`; stop if `status` is no longer `in_progress`. Results for removed
symbols are rejected with "not part of this job". The reference agent does this.

### Prompt bundle (response of `poll` / `prompt`)

```jsonc
{
  "job": { "id": 7, "scope": "all", "symbols": ["AKAM", "…"], "status": "in_progress", "progress": { "done": 0, "total": 32, … } },
  "promptVersion": "2026-12-09.2",
  "strategy": { "recommended": "per-symbol", "explanation": "…" },
  "system": "You are PulseWatch's equity research analyst … Output: ONLY the JSON object …",
  "symbols": [ { "symbol": "AKAM", "prompt": "# Analyze AKAM — Akamai …\n## Market data …\n## Investor's position …" } ],
  "portfolio": { "system": "…", "prompt": "# Portfolio review …", "schema": { … } },   // null for "selected" jobs
  "combined": "single text prompt with everything (fallback)",
  "schemas": { "symbol": { … }, "portfolio": { … } }
}
```

### Symbol result (one object per symbol)

```json
{
  "symbol": "AKAM", "asOf": "2026-12-10", "rating": "buy", "conviction": 68, "horizon": "12 months",
  "fairValue": 132.5,
  "analystConsensus": { "mean": 128.4, "low": 95, "high": 165, "analysts": 21, "source": "S&P Global via StockAnalysis", "date": "2026-12-08" },
  "zones": { "strongBuy": {"low": 92.8, "high": 106}, "buy": {"low": 106, "high": 125.9}, "hold": {"low": 125.9, "high": 139.1},
             "profitTake": {"low": 139.1, "high": 152.4}, "sellReduce": {"low": 152.4, "high": 172.3} },
  "idealBuy": 99.4, "idealSell": 161.7, "maxWorthPaying": 125.9,
  "sector": "Technology", "industry": "Content delivery / security",
  "summary": "≤600 chars, shown in the hover tooltip",
  "thesis": "…", "bullCase": ["…"], "bearCase": ["…"],
  "catalysts": [{ "event": "Q4 earnings", "date": "2027-02-16" }], "risks": ["…"],
  "positionAction": { "action": "hold", "rationale": "Already a large share of the portfolio; …" },
  "earnings": { "nextDate": "2027-02-16", "lastQuarter": "Beat on revenue, guided security growth to …" },
  "sources": [{ "title": "StockAnalysis forecast", "url": "https://stockanalysis.com/stocks/akam/forecast/", "date": "2026-12-08" }]
}
```

`rating`: `strong_buy | buy | hold | reduce | sell` · `positionAction.action`: `start | add | hold | trim | exit | avoid | watch`.
Required for acceptance: `symbol`, `rating`, `fairValue > 0`, `summary`. Missing zones are derived from fair value using the
PulseWatch v1 bands (70–80 / 80–95 / 95–105 / 105–115 / 115–130 %). Every submission is stored as a new history row — nothing is overwritten.

### Portfolio result

```json
{ "asOf": "2026-12-10", "summary": "…", "healthScore": 64, "riskLevel": "elevated",
  "diversification": "…", "concentrationWarnings": ["AKAM is a large single-name weight …"], "themes": ["AI infrastructure", "…"],
  "actions": [{ "symbol": "AKAM", "action": "trim", "priority": "high", "rationale": "…" }],
  "risks": ["…"], "opportunities": ["…"] }
```

## Minimal agent loop (pseudo-code)

```text
loop forever:
    bundle = POST /api/agent/poll            # 204 → sleep 60 s, continue
    for each s in bundle.symbols (2–4 in parallel):
        text = LLM(system = bundle.system, user = s.prompt, tools = web search)
        POST /api/agent/jobs/{id}/results  { "results": [ parse_json(text) ] }
    if bundle.portfolio:
        p = GET /api/agent/jobs/{id}/prompt  # now includes the fresh symbol results
        POST /api/agent/jobs/{id}/results  { "portfolio": LLM(p.portfolio.system, p.portfolio.prompt) }
    # job auto-completes; call /fail on unrecoverable errors
```

A complete implementation using Claude with web search lives in [`agent/agent.ts`](../agent/agent.ts) and can run as a
Docker compose profile (`docker compose --profile agent up -d`).

### Driving it from Claude Code instead

You can also let an interactive Claude Code session be the agent, e.g.:

```
/loop 15m Check https://<host>:8443/api/agent/poll with curl --cacert cert.pem -H "Authorization: Bearer $PULSEWATCH_TOKEN".
If a job is returned, research each symbol prompt with web search, POST each JSON result to /api/agent/jobs/<id>/results,
then fetch the prompt again and submit the portfolio review.
```

## curl cheat-sheet

```bash
H="Authorization: Bearer $PULSEWATCH_TOKEN"; B=https://192.168.1.50:8443
curl --cacert cert.pem -X POST -H "$H" $B/api/agent/poll | jq '.job, .symbols[0].prompt'
curl --cacert cert.pem -X POST -H "$H" -H 'Content-Type: application/json' \
     -d @akam.json $B/api/agent/jobs/7/results          # akam.json = {"results":[{...}]}
```
