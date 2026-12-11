# PulseWatch v2

Self-hosted portfolio + watchlist tracker for one person, built for big screens (23"+), with live US quotes incl. pre/after-hours,
P/L analytics, a My Stocks Portfolio (Android) CSV importer and an **AInalyze** hand-off to any external AI agent.

* **One container**, Node 24 + built-in SQLite (`node:sqlite`, no native modules → runs on x86 and ARM: NAS, Raspberry Pi, mini-PC).
* **HTTPS on the LAN** with an auto-generated self-signed certificate (`https://<host-ip>:8443`).
* **All data lives in one host folder, `./data`** (database, settings, API keys, agent token, UI preferences, certificate, backups).
  It survives rebuilds, `docker compose down`, `down -v` and re-creating the container.

## Cash in the brokerage account

The portfolio value is holdings + cash. Cash is a ledger:
- **Manual entries:** deposits and withdrawals, or an explicit overwrite to match your broker (greyed out until you
  tick it).
- **Buys** are paid from cash by default ("Paid externally" is the alternative).
- **Sales** keep the proceeds as cash by default ("Withdraw" is the alternative).
- **Edits:** editing or deleting a trade in the transaction editor updates its cash entry.
- **CSV imports** (Merge or Rebuild) never change the balance.

AInalyze sees the cash and names concrete moves: how much to trim and where the money goes, or how a buy is funded.

## Quick start (any Docker host)

```bash
# copy this folder to the target machine (or: ./scripts/package.sh → scp the tarball)
cp .env.example .env          # optional: set PW_TLS_HOSTS=<host LAN IP>, password, Alpaca keys
docker compose up -d --build
# open https://<host-ip>:8443  → accept the self-signed certificate once
```

Set `PW_TLS_HOSTS` to the IP/hostname you type in the browser so the certificate matches (the container can't see the host's LAN IP).
To stop browser warnings completely, download `https://<host>:8443/cert.pem` and add it to your OS/browser trust store.

**Offline / no build on the target:** `docker build -t pulsewatch:2 . && docker save pulsewatch:2 | gzip > pulsewatch.tar.gz`,
copy it over, then `docker load < pulsewatch.tar.gz` and `docker compose up -d` (for an ARM target build with
`docker buildx build --platform linux/arm64 -t pulsewatch:2 --load .`).

Updating: `docker compose up -d --build`. `./data` is kept and schema migrations run automatically.

## Your data

| What | Where |
| --- | --- |
| Portfolio, transactions, watchlist, favourites, alerts, notes, AI research & jobs, history | `./data/pulsewatch.sqlite` |
| Settings: Alpaca keys, refresh intervals, agent token, ECB rate, **UI preferences** (theme, density, sort, grouping, ranges) | same database, so they follow you to any browser |
| TLS certificate (stable across re-creates; reused while it covers all names) | `./data/certs/` |
| Backups: automatic daily snapshot (14 kept) + one before every import (20 kept) + *Back up now* | `./data/backups/` |
| Container config (port, `PW_TLS_HOSTS`, password, `PW_DATA_PATH`) | `.env` |

* **Move to another machine / back up everything:** `docker compose down`, copy the whole project folder (incl. `./data` and `.env`), then `docker compose up -d --build` there.
* **Restore a backup:** `docker compose down`, copy a file from `./data/backups/` over `./data/pulsewatch.sqlite` (delete the `-wal`/`-shm` files), `docker compose up -d`.
* On start PulseWatch checks that `/data` is on persistent storage. If it isn't, it shows a red warning in the UI (details in *Settings → Data & backup*).
* Store the data elsewhere (e.g. a NAS share) with `PW_DATA_PATH=/volume1/pulsewatch` in `.env`. On Linux the container fixes folder ownership itself.

## Features

**Portfolio** — value, **base value (cost basis)**, **unrealized gain/loss** ($ and %) for the whole portfolio and every symbol,
today's change, extended-hours impact, realized P/L from sells, weight, 52-week range with your average cost marked, 30-day trend,
technical score, AI rating/zone. Hover any symbol for a detail card (position, market data, technicals, AI summary). Group by type or sector,
sort any column, pin favourites. Click a row for a drawer with an interactive chart (1D…2Y, extended-hours shading, avg-cost / fair-value /
AI-zone / alert lines), transactions editor, research history and alerts & notes. Density setting (compact / comfortable / large).

**Edit transactions** — every row has an edit button (hover; the "N transactions" link under Shares does the same). It opens a spreadsheet-style
grid: change date, buy/sell, shares, price, commission or notes, add/duplicate/delete rows, and see a live before → after preview of shares,
average price, cost basis and P/L. Save applies everything in one atomic step (sells exceeding the shares held at that date are rejected);
<kbd>Ctrl/⌘ S</kbd> saves. The main table shows only the resulting position (shares, average price, cost basis).

**Favourites** — click the ☆ on any row (or in the symbol drawer). Favourites get their own filter, and when grouping by *Type* they
form the top group above Holdings and Watchlist.

**EUR value** — the Portfolio value tile also shows the value in EUR at the ECB euro reference rate. The rate is checked hourly
(every 10 min around the ~16:00 CET publication, with conditional requests and back-off), roughly 30–40 tiny requests a day.

**Watchlist** — every imported symbol is watched automatically; add more from the search box (press <kbd>/</kbd>) with 0 shares.

**Import** — My Stocks Portfolio → *Export CSV*. Choose **Merge** (CSV symbols overwrite their transactions, everything else stays)
or **Rebuild** (CSV becomes the base; optionally keep watch-only symbols). A preview shows new / updated / removed before applying,
and the DB is backed up first. Header rows without shares become watch entries; Buy/Sell rows become transactions (average-cost method).

**Export back to My Stocks Portfolio** — *Import CSV → Export for My Stocks Portfolio…* (or Settings → Data) downloads a CSV in the exact
layout of the Android app's own export (header rows per symbol, Yahoo exchange codes, `BRK-B`, local dates with GMT offset), so data
moves both ways. Re-exporting an unchanged MSP import reproduces the original file byte-for-byte.

**Sync status** — the pill next to the market clock shows when prices last updated successfully (green = on schedule, amber = late or some symbols
stale, **blinking red** = providers failing or the connection to the server lost). Hover it for per-provider details and the last error.

**Market hours** — pre-market 04:00–09:30, regular 09:30–16:00, after-hours 16:00–20:00 ET, NYSE holidays and early closes, with
a live countdown. Quotes show the regular price plus an orange PRE/POST line; the KPI row shows how extended hours move your holdings.

**Analytics** — portfolio value vs. cost basis over time (reconstructed from your transactions and daily closes), return %, max drawdown,
best/worst day, up/down days, top-5 weight, effective number of holdings, heatmap (size = value, colour = today or total %),
contribution to P/L, sector allocation, upside to AI fair value. Intraday portfolio snapshots every 5 minutes.

**History** — an optional PulseWatch v1 export placed at `seed/legacy-live-data.json` (watchlist, alerts, researched price ranges) is migrated on first start; it is git-ignored because it holds personal data. Every AI result is kept
as a new row, so you can see how each view evolved. Price alerts fire as toasts + desktop notifications.

## Market data — why Alpaca (and what else is used)

| Source | Used for | Limits |
| --- | --- | --- |
| **Alpaca** (free key) | real-time regular-session prices (IEX), daily bars, market clock | 200 req/min. PulseWatch fetches **all symbols in one batched request** per refresh, so 25 or 100 symbols cost 1 call every 15 s. |
| TradingView scanner (no key) | pre/post-market prices, OTC symbols (e.g. ABBNY), consolidated volume/high/low, sector, market cap, next earnings, logos; full fallback without Alpaca | ~15 min delayed, batched |
| Yahoo chart API (no key) | daily history for symbols Alpaca lacks (OTC) | best effort, backs off on 429 |

Polling happens **once on the server** and is pushed to all open browsers via Server-Sent Events, so extra tabs/screens cost nothing.
Alternatives considered: Finnhub (60/min but one call per symbol), Twelve Data (8/min free), Polygon/Massive (5/min free), FMP (250/day) —
all worse for >20 symbols at 15-second refresh. Alpaca's batched snapshot endpoint is the best free option; with a paid Alpaca
"Algo Trader Plus" plan set `ALPACA_FEED=sip` for full consolidated real-time data.

## AInalyze

Buttons **AInalyze all** / **AInalyze selected** (row checkboxes) create a job. Your agent polls `POST /api/agent/poll`, gets one scripted prompt per
symbol (position, cost, P/L, weight, technicals, previous view) plus a portfolio prompt, researches each symbol separately and posts JSON back.
The **Queue** chip in the top bar lists the symbols still waiting per job; remove single symbols (×) or cancel a job. Symbols drop out
as the agent posts each result. The prompts live in `server/ai/prompt.ts` (versioned). Protocol: **[docs/AGENT_API.md](docs/AGENT_API.md)**.

A ready-made agent (Claude Opus 5.5 + web search/fetch) is included:

```bash
# in .env: PW_AGENT_TOKEN=<choose a long random string>, PULSEWATCH_TOKEN=<same>, ANTHROPIC_API_KEY=...
docker compose --profile agent up -d --build
```

**Any other agent (Codex, Hermes Agent, Claude Code, …):** run the watcher `python3 agent/pw_watch.py --env agent/watch.env`. It checks the queue for free every minute and starts your agent CLI only when there is a job, so no tokens are spent on polling (see [docs/AGENT_API.md](docs/AGENT_API.md#connecting-any-agent-cli-codex-hermes-agent-claude-code--without-wasting-tokens)).

The bundled Claude agent also runs outside Docker with Node 24: `cd agent && npm install && PULSEWATCH_URL=https://<host>:8443 PULSEWATCH_TOKEN=... NODE_EXTRA_CA_CERTS=cert.pem node agent.ts`
(on a workstation, `ant auth login` works instead of an API key). Each full run does web research for every symbol — expect API cost to scale with the number of symbols and `AGENT_EFFORT`.

## Configuration (`.env`)

See `.env.example`. Most used: `PW_TLS_HOSTS`, `PW_PASSWORD` (optional UI password), `PW_AGENT_TOKEN`, `ALPACA_KEY_ID` / `ALPACA_SECRET_KEY`
(or enter keys in Settings), refresh intervals. Use your own certificate by placing `cert.pem` + `key.pem` in `./data/certs` (and deleting `san.txt`).

## Development

```bash
npm install
npm run dev:server          # API on https://localhost:8443 (data in ./data)
npm run dev:web             # Vite UI on http://localhost:5173 (proxies /api)
npm test && npm run typecheck
```

Layout: `server/` (Fastify API, market engine, importer, AI jobs/prompts), `web/` (React + Vite UI, lightweight-charts), `agent/` (reference agent),
`seed/` (v1 data), `docs/`.

*Quotes may be delayed; AI research is educational and not financial advice.*
