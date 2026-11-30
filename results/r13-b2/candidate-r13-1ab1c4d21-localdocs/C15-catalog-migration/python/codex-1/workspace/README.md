# Catalog migration

One Dex Flow owns each migration number and takes a branch ID at start. It returns the number of records read and written. The provided catalog endpoints are called directly over HTTP.

- The start Step runs the export reader and catalog writer in parallel. The reader follows cursor order and commits progress after each page. It stops when the export returns a null cursor.
- The writer reads only the committed prefix of the export and sends one record at a time, waiting for a successful response before sending the next. It commits its count in small batches. A durable timer checks for new work when the writer catches up.
- Dex owns progress, scheduling, and completion. A local SQLite spool holds the export payload because an independent reader can get up to two million records ahead of the writer. The spool keys pages and records by Dex run ID and export position. A page is committed to SQLite before it is counted in Dex. A retried read reuses a staged page, and the writer reads only positions Dex has counted.
- Writes use the original record number so an uncertain result can be retried safely. The destination applies each record at most once. Counts report confirmed records, including acknowledgments from a retry.

The fixed shutdown date is an external constraint. Start the migration early enough for the cursor chain to reach the end before shutdown. The writer can continue from the spool after shutdown.

## Run

Install the pinned packages with `uv sync --locked` using Python 3.11 or newer. Point `DEX_SERVER_ADDRESS` at your Dex Server (default `127.0.0.1:8801`). Set `DEX_TEST_SERVICES_URL` to the supplied HTTP base URL in the Worker's environment.

Once Dex reports that it is ready, start the Worker in one terminal and keep it running.

```sh
uv run --locked python controller.py worker
```

Use the controller in a second terminal. Each command prints JSON. Starting the same migration number and branch again returns the same run ID while Dex retains it. Starting that number for a different branch is rejected.

```sh
uv run --locked python controller.py start 1042 north
uv run --locked python controller.py status 1042
uv run --locked python controller.py wait 1042 --timeout 120
```

Use `status` during the run to see the committed counts and whether the export has finished. `wait` returns the final counts on success, exit code 1 on failure, or exit code 2 if the wait expires while the migration continues. The user actions are starting a migration and reading its progress or final result. Processing starts immediately and continues automatically.

Use one Worker host with a persistent local disk. Keep the same `MIGRATION_DATA_DIR` (default `.migration`) across Worker restarts. The spool retains exported pages for recovery, including completed runs. Provision disk for the full export and retain the spool for as long as the corresponding runs may need recovery. Migration numbers must be unique across branches.

## Check the source

```sh
mkdir -p .migration/definitions &&
  dexcli visualize migration.py --json --out .migration/definitions/CatalogMigration &&
  uv run --locked python -m py_compile catalog_io.py migration.py controller.py
```
