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

### Portfolio context in every symbol prompt

The agent researches one symbol at a time, but buy, hold or trim depends on the rest of the portfolio. Each symbol
prompt therefore has a compact **Portfolio context** section. It holds the decision-relevant facts, not the full
holdings list (computed once per bundle from PulseWatch's data):

- **Portfolio:** total value, number of holdings, unrealized P/L, equal weight, top-5 weight, effective number of
  holdings (1/HHI), the 5 largest positions.
- **This position:** rank and weight, weight relative to equal weight, what 1% of the portfolio is in $ and shares.
  For watch-only symbols: the size of a 2% and a 5% starter position instead.
- **Sector and industry overlap:** sector share of the portfolio and the other holdings in it.
- **Risk** (90 trading days of daily bars): volatility vs the portfolio, correlation and beta vs the rest of the
  portfolio, share of portfolio volatility, the 3 most correlated holdings.
- **P/L and history:** unrealized P/L and its share of the portfolio total, today's move, number of transactions,
  holding period, realized P/L, where the average cost sits in the 52-week range.
- **The latest portfolio review:** its action and any concentration warning for this symbol.
- **Cash and reinvestment:** cash available in the brokerage account (and how many shares of this symbol it buys),
  the best-value buy-rated symbols from PulseWatch's research as reinvestment candidates, and the watch-list symbols.
  Weights everywhere are shares of the total portfolio including cash.

`positionAction` must be executable: `amountUsd`, `shares` and `moves`, e.g.
`[{"from":"AKAM","to":"MSFT","amountUsd":2500},{"from":"AKAM","to":"CASH","amountUsd":1500}]` for "trim AKAM by
$4,000: $2,500 into MSFT, keep $1,500 as cash". `CASH` is the brokerage cash, and starts/adds say how they are funded.
The portfolio review gives the same per action, plus a `cashPlan` for the available cash.

The system prompt keeps two things apart. The rating and fair value judge the **security**. `positionAction` judges
**this investor**: weight, overlap, correlation and P/L, with a target size in % and shares whenever it suggests
start, add or trim.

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

## Connecting any agent CLI (Codex, Hermes Agent, Claude Code, …) without wasting tokens

Don't let an LLM poll every minute: each check would be a paid model turn, about 1,440 a day, almost all of them
"nothing to do". Use the bundled **watcher** instead. It is plain Python (standard library only), polls PulseWatch for
free and starts your agent **only when a job is queued**:

```
pw_watch.py  ── every N min (cron or service): GET /api/agent/jobs/next (0 tokens) ──► 204 → sleep
     │ job found
     ├─ claims the job, renders agent/AGENT_PROMPT.md (exact curl steps, schemas, rules)
     ├─ runs AGENT_CMD once  ──►  your agent: fetch bundle → research each symbol → POST results
     ├─ keeps the lease alive; stops the agent if you cancel the job in the UI or after JOB_TIMEOUT_MINUTES
     └─ agent stopped early → one retry for the remaining symbols → then complete with what arrived, or fail
```

### Where things run

```
 PulseWatch host (Docker)                         Agent host (Codex / Hermes / Claude Code …)
 ┌──────────────────────────┐   HTTPS over LAN   ┌──────────────────────────────────────────┐
 │ PulseWatch :8443 (8755…) │ ◄───────────────── │ pw_watch.py  (cron/service, 0 tokens)     │
 │  queue, prompts, results │                    │    └─ starts the agent CLI per job        │
 └──────────────────────────┘                    │         └─ curl → PulseWatch, web search  │
                                                  └──────────────────────────────────────────┘
```

The watcher runs **on the agent host**, because it starts the agent CLI locally. That machine needs only **python3,
curl and the agent CLI**, not the PulseWatch repo. It downloads the single script from PulseWatch, and the
job-specific driver prompt is served by PulseWatch for each job.

**Setup (one command):** open *Settings → AI agent connection → Set up an agent machine* in PulseWatch via its LAN
address. Choose:

- the **agent**: Claude Code, OpenAI Codex CLI, Hermes Agent, or a custom command;
- **model** and **effort**: free-form, blank = the CLI's default. Model names change often; the form links each
  agent's current list ([Claude Code model config](https://code.claude.com/docs/en/model-config),
  [Claude model IDs](https://docs.claude.com/en/docs/about-claude/models/overview),
  [Codex models](https://developers.openai.com/codex/models),
  [Hermes providers](https://hermesagent.com/docs/integrations/providers)). Effort is passed as `--effort` (Claude
  Code), `-c model_reasoning_effort='"…"'` (Codex) or `--reasoning` (Hermes);
- an optional display name;
- **how to run the watcher**: *Cron job* (default: `pw_watch.py --once` from crontab), *Background service*
  (launchd on macOS, systemd `--user` on Linux) or *Manual*;
- **how often to check the queue** (minutes, default 1). Each check is one small HTTPS request, so it uses no AI tokens;
- under *Advanced*: install folder (default `~/pulsewatch-agent`), job timeout, attempts per job.

PulseWatch remembers these settings and builds one self-contained setup script. The script contains the watcher,
PulseWatch's certificate, `watch.env` with the token, and the schedule. You can get it three ways:

| Option | What you run on the agent machine |
| --- | --- |
| **Copy one-line command** | `curl -fsS -k --pinnedpubkey 'sha256//…' https://<host>:<port>/setup/agent/<code> \| bash`. The link works once and expires after 15 minutes. `--pinnedpubkey` makes curl abort unless the server presents PulseWatch's own key, so the script can't come from an impostor. |
| **Copy as base64 paste** | One gzip+base64 block (≈12 KB) that decodes itself to a private temp file, runs and deletes it. Nothing is downloaded. |
| **Download script** | `pulsewatch-agent-setup.sh`: copy it over (scp/USB), then `bash pulsewatch-agent-setup.sh`. |

The script:
1. checks for python3, curl and the agent CLI, and prints the install hint if one is missing;
2. writes the files with mode 600/700;
3. runs `pw_watch.py --check` and stops with the reason if anything fails;
4. installs the cron entry or service, replacing any earlier one;
5. writes `uninstall.sh`.

**Log:** `watcher.log` (cron, launchd, plain background process) is rotated by the watcher at *Max log size*
(default 5 MB), keeping `watcher.log.1` and `.2`. Idle cron checks write nothing. Only jobs and errors are logged, plus
the agent's own output. The Linux background service logs to journald, which rotates on its own.

**Scratch folder:** each run starts the agent in a fresh temporary folder, which is its working directory, and the
watcher deletes that folder afterwards. The agent never has to run `rm`. Approval reviewers tend to block clean-up
commands like that, which is why Codex once reported "cleanup could not be completed".

Re-running it is safe. `pw_watch.py` holds a lock per config, so a cron run that overlaps a long job exits immediately
and two agents never work at the same time.

Agent commands the setup uses (model and effort flags are inserted when set):

| Agent | `AGENT_CMD` |
| --- | --- |
| Claude Code | `claude -p "$(cat {prompt_file})" --allowedTools "Bash(curl:*) Bash(python3:*) Read Write WebSearch WebFetch"` (+ `--model`, `--effort`) |
| OpenAI Codex CLI | `codex exec --skip-git-repo-check -s workspace-write -c sandbox_workspace_write.network_access=true -c web_search='"live"' "$(cat {prompt_file})"` (+ `-m`, `-c model_reasoning_effort='"…"'`). `exec` defaults to a read-only sandbox without network, so these flags give curl network access and turn on live web search. `approval_policy="never"` is needed since Codex CLI 0.174: `exec` no longer forces it, so an unattended run would otherwise fail with "approval request failed". Commands still stay inside the sandbox. |
| Hermes Agent | `hermes chat --query-file {prompt_file} --oneshot -Q --yolo` (+ `-m`, `--reasoning`). The prompt is read verbatim, the CLI answers and exits, and `--yolo` is needed because nobody is there to approve tool calls. |

Manual setup still works: `GET /api/agent/watcher.py` (with the token), `GET /cert.pem`, a `watch.env` like
`agent/watch.env.example`, then `python3 pw_watch.py --env watch.env --check`.

Network checklist:
- **Address:** use the PulseWatch host's LAN IP or name and the **published** port (`PW_PUBLISH_PORT`). Never use
  localhost, which on the agent host means the agent host itself.
- **Certificate:** that address must be in `PW_TLS_HOSTS` on the PulseWatch host. After changing it, run
  `docker compose up -d` and download `cert.pem` again. `--check` reports a mismatch explicitly.
- **Firewall:** the agent host must reach the port. `--check` tests the TCP connection separately.

`AGENT_CMD` can be any command that runs an agent non-interactively; `{prompt_file}` and `{job_id}` are substituted. The agent needs **shell access with curl** (to call PulseWatch) and **web search/fetch** (for the research).

The token never appears in the prompt: the agent gets it as `$PULSEWATCH_TOKEN` in its environment, and the prompt
tells it to use only that variable. While the watcher runs, the UI shows the agent as online. Tokens are spent only
on the research itself, roughly one research conversation per symbol. *AInalyze selected* keeps runs small.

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
