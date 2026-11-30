# Library catalog migration

One Dex Flow represents a migration number and its branch. It starts a reader and an ordered writer in parallel. The reader stages each cursor page on durable disk, then commits its record count and publishes a page-ready message keyed by export position. The writer waits for each successive page and checkpoints one acknowledged catalog write at a time. The final export marker lets the writer complete only after it has drained every page and the counts match. If export retries are exhausted, the reader signals failure and the writer drains the committed pages before failing the migration. Exhausted write retries fail the migration at that record.

Dex owns the identity, handoff signals, counts, and final result. The spool holds immutable export pages, which can exceed a single Dex run's state budget at 2 million records. The fixed old-system shutdown is enforced by the provider. Start the migration as early as possible. The writer may continue after shutdown using the staged pages.

The export is assumed to return a stable sequence for a branch. Use one migration number per logical migration and avoid running overlapping migrations of the same branch. A repeated start with the same number and branch attaches to the retained run. The provider deduplicates writes by record number, so a retry after an uncertain acknowledgement uses the same number.

## Run it

Build with Java 17 or later and Maven.

```sh
mvn package
```

Set `DEX_TEST_SERVICES_URL` to the supplied service base URL and `DEX_SERVER_ADDRESS` to your Dex gRPC address. The Dex address defaults to `127.0.0.1:8801`. Start the worker and wait for its ready message.

```sh
./migration worker
```

Use another terminal with the same Dex address. The controller prints JSON.

```sh
./migration start 2026-001 north
./migration status 2026-001
./migration wait 2026-001
```

`status` reads the committed counts together and includes the export and Dex run statuses. `wait` returns the final result or the failed run's state and error, with a nonzero exit code for an unsuccessful migration. Reusing a migration number for a different branch is rejected while Dex retains the run.

The worker stores staged pages under `.migration-data/pages` by default. Keep this directory on a persistent filesystem that supports hard links and directory sync, with space for the largest export. Set `MIGRATION_DATA_DIR` to change its parent. A replacement worker must use the same spool directory. Retain those files while a migration is active. They stay on disk after the run closes.
