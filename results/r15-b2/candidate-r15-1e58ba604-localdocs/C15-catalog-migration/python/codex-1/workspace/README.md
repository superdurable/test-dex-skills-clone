# Library catalog migration

One Dex Flow owns each migration number and branch. Its reader follows the export cursor and publishes one page notification per durable read. Its writer waits for those notifications in sequence and makes one destination call at a time. Reading and writing use separate Steps and retry independently.

SQLite holds immutable export pages keyed by Dex run ID and page sequence. Dex holds the migration identity, committed counts, and small page notifications. The spool allows up to 2 million records to accumulate on disk without making the reader wait for the writer or keeping the catalog in Dex state. A read retry uses a page already in the spool before contacting the old catalog again. A write retry sends the same record numbers. The writer advances its count in batches and returns both totals after the final page has been written.

The export is assumed to stay stable for a branch throughout a migration, as described in SERVICES.md. The old catalog enforces its own shutdown date. The Flow can continue writing from the spool after that date. The worker runs on one host with a persistent spool on local disk. Worker restarts must use the same spool path.

## Run locally

Install the pinned dependencies in a Python 3.11+ environment.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Use an existing Dex endpoint or start your own development server. For a new
server, choose unused ports and a dedicated state directory. Keep
`DEX_TEST_SERVICES_URL` set to the provided base URL for the worker.

```sh
dexcli dev --dex-port=18801 --web-port=18802 --open=false --connectors-mcp=false \
  --zd-data-dir=.catalog-state/dex-server --server-log-folder=.catalog-state/dex-logs
```

Run the worker in a second terminal and wait for its readiness message.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 .venv/bin/python controller.py worker
```

Set `DEX_SERVER_ADDRESS=127.0.0.1:18801` in the controller's terminal, or pass
`--server 127.0.0.1:18801` before the subcommand.

```sh
.venv/bin/python controller.py start MIG-001 north
.venv/bin/python controller.py status MIG-001
.venv/bin/python controller.py wait MIG-001
```

The commands print JSON. The migration number is a unique string. Repeating
`start` with the same number and branch returns the existing run. Reusing the
number for a different branch is rejected. Starting is the only action required
from a librarian. `status` reads committed counts from Dex even without a
worker. `wait` exits successfully when the run reports both final totals and
returns a nonzero exit code on failure.

`records_read` advances once per page. `records_written` advances once per batch
of up to 25 acknowledgments. `export_complete` marks the point when every page
has been durably staged. The destination's record-number deduplication makes
retries safe even if it accepted a write before the worker received the response
or committed its count. A permanent rejection or exhausted retries fails the
run and leaves its committed progress available. The source shutdown date
doesn't impose a timeout on the writer.

The default worker state directory is `.catalog-state`. Set
`CATALOG_STATE_DIR` or pass `--state-dir` to use a different path. Retain
`export.sqlite3` and its SQLite sidecar files for unfinished runs. The spool
retains exported pages after completion as well.

Validate the Flow definition with
`dexcli visualize catalog_migration.py --json --out - --python .venv/bin/python`.
