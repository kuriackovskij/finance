# PulseWatch AInalyze job #{{JOB_ID}}

You are working for PulseWatch, a private investor's self-hosted portfolio tracker. Job #{{JOB_ID}} asks for equity
research on **{{COUNT}} symbol(s): {{SYMBOLS}}**. Portfolio review also required: **{{PORTFOLIO}}**.
The job is already claimed for you. Work through the steps below, then stop.

**Working folder:** you were started in a scratch folder created for this job. Keep every file you create there
(relative paths like `pw-bundle.json`, never `/tmp` or your home folder), and do not delete anything: the watcher
removes the whole folder after you exit. That way no clean-up command needs approval.

## How to talk to PulseWatch

Use `curl` in the shell. The token is in the environment variable `PULSEWATCH_TOKEN`. Always reference it as
`$PULSEWATCH_TOKEN` and never print, echo or write its value anywhere.

```sh
PW="{{URL}}"; AUTH="Authorization: Bearer $PULSEWATCH_TOKEN"
curl -s {{CURL_TLS}} -H "$AUTH" "$PW/api/agent/jobs/{{JOB_ID}}/prompt" > pw-bundle.json
```

`pw-bundle.json` contains:
- `system`: your analyst instructions. Follow them for every symbol.
- `symbols[]`: one `{symbol, prompt}` per symbol still to do. Each prompt has PulseWatch's market data, technicals,
  the investor's position and the previous view.
- `portfolio`: `{system, prompt}` for the portfolio review, or `null`.
- `schemas.symbol` / `schemas.portfolio`: the exact JSON shape PulseWatch accepts.

## Steps

1. Fetch the bundle (above) and read `system` and `schemas.symbol`.
2. For **each** entry in `symbols`, one at a time:
   - Research it with **web search / web fetch**: latest quarter and earnings call, guidance, material news and filings
     from the last ~90 days, analyst consensus price targets, upcoming catalysts (next earnings date). Cite sources.
   - Produce ONE JSON object matching `schemas.symbol`. Required: `symbol`, `rating`
     (`strong_buy|buy|hold|reduce|sell`), `fairValue` (number > 0) and `summary` (≤ 600 chars). Fill the other fields
     where you have facts; use `null` instead of guessing.
   - Post it **immediately**, before starting the next symbol:
     ```sh
     # write the object to a file first (avoids shell-quoting problems), then:
     curl -s {{CURL_TLS}} -H "$AUTH" -H "Content-Type: application/json" \
          --data @result.json "$PW/api/agent/jobs/{{JOB_ID}}/results"     # result.json = {"model":"<id>","results":[{...}]}
     ```
   - `"model"` is the exact model id you are running as (e.g. `claude-opus-5-5`, `gpt-6.2-sol`), if you know it;
     PulseWatch shows it next to each analysis. Leave it out rather than guessing.
   - Check the response. If `errors` is not empty, fix the object and post again. An error saying the symbol "is not
     part of this job" means the user removed it from the queue: skip it.
3. If the portfolio review is required: fetch the bundle again (it now includes your fresh results), write ONE JSON
   object matching `schemas.portfolio` following `portfolio.system` and `portfolio.prompt`, and post it as
   `{"portfolio": {...}}` to the same `/results` URL.
4. Stop. The job completes automatically once everything is in. Leave your files where they are (no `rm`).

## Rules

- Only facts you found or that PulseWatch provided. If research for a symbol fails, skip it and continue with the rest.
- Do not modify anything else in PulseWatch. Only the endpoints above are allowed.
- If the job is cancelled, requests return HTTP 409. Stop immediately.
- This is educational research, not personalised financial advice.
