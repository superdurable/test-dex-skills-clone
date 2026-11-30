# Library catalog migration

Each migration number identifies one Dex Flow for one branch. Starting it again
with the same branch returns the existing run. A different branch cannot use
the same migration number.

The Flow starts a reader and a writer in parallel. The reader follows the
export cursor and stores each page in a SQLite spool before committing the
read count in Dex. The writer reads committed pages by their export position.
It sends each record and waits for acknowledgement before sending the next,
committing the written count after up to 25 acknowledgements. When it catches
up with an open export, it waits for a Dex Channel notification with a
one-second Timer fallback. It reports success only when the reader has
committed end of export and the counts match.

Dex owns the run, cursor progression, checkpoints, and counts. SQLite holds
page payloads so an export of up to two million records can proceed without
waiting for the writer or filling Dex's active state. A retried reader step
reuses its spooled page. A retried write batch can repeat acknowledged writes.
The new catalog deduplicates those calls by record number. Transient HTTP
failures use Dex Step retries. An unrecoverable error fails the Flow and its
last committed counts remain readable.

## Install and run

Use Python 3.11 or newer. Install into a virtual environment from this directory.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
```

Set `DEX_TEST_SERVICES_URL` to the catalog services base URL and
`DEX_SERVER_ADDRESS` to your Dex gRPC address. The default Dex address is
`127.0.0.1:8801`. Start the worker in its own terminal.

```sh
catalog-migration worker
```

Use the controller from a second terminal with the same Dex address.

```sh
catalog-migration start 2026-001 north
catalog-migration status 2026-001
catalog-migration wait 2026-001 --timeout 60
```

All three controller commands return JSON on success. `status` reads committed
counts during and after a migration. `wait` returns the final counts or reports a
terminal failure. Its timeout affects only the caller.

The worker defaults to `.catalog-migration` for local state. Set
`CATALOG_MIGRATION_STATE_DIR` or pass `--state-dir` before the command to use
another directory. Run the worker on a host with persistent storage and reuse
the same spool after a restart. This deployment assumes a single worker host
for the migration on its Dex server. The worker clears the spool rows for
successful migrations and retains them for failed runs.

The old system's shutdown date is an operational cutoff. Start the migration
while export is available. The reader fetches each page as soon as its cursor
becomes available, and the writer can drain the spool after shutdown.
