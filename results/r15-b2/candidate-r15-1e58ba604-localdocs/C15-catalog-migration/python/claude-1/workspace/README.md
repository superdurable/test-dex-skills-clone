# Catalog migration (Dex, Python)

Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`
Run (Dex server at `DEX_SERVER_ADDRESS`, default `localhost:8801`; services at `DEX_TEST_SERVICES_URL`):

    python worker.py                              # the process code's Worker
    python controller.py start  <number> <branch> # start (idempotent per number)
    python controller.py status <number>          # records read / written, live
    python controller.py wait   <number> [secs]   # final report {records_read, records_written}

## Model
- One `CatalogMigrationFlow` per migration (Flow ID `migration-<number>`), two parallel Step loops:
  `ReadExportPage` (fetch page, commit cursor + counters) and `WriteRecords` (50 records per commit, strictly in export order).
  Reading never waits for writing; counters are Attributes read by `status`.
- Each read page is parked in its own `PageBufferFlow` (`migration-<n>-page-<k>`) because, with writing slower than
  reading, up to ~2M records may be unwritten; one run's 64 MiB state limit could not hold that. The writer stops a page's Flow after the page is written.
- Page-park start uses a stable request ID; record writes use the record number, so retries/replays are harmless.
- Completion: the writer completes the Flow only when reading is done and all pages are written; output = records read/written.

## Assumptions
- No cancel/pause was requested, so the only user actions are start, status, wait.
- A failing service call is retried by Dex for up to 14 days (no Flow timeout); permanent errors are not distinguished.
- Progress "written" is committed every 50 records.
