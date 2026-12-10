# seed/

Optional one-time migration data from PulseWatch v1.

Put a v1 export here as `legacy-live-data.json` and PulseWatch imports its watchlist, alerts and researched price
ranges into the database on first start (or via *Settings → Re-import v1 legacy archive*). PulseWatch works fine
without it.

`legacy-live-data.json` holds personal data and is **git-ignored** — it is never committed. Once imported, everything
lives in `../data/pulsewatch.sqlite`.
