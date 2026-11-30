# Library catalog migration

A migration number identifies one Dex Flow and is bound to one branch for as
long as Dex retains the run. Starting it is the only business action. The
controller can read progress and wait for the outcome.

The Flow forks a cursor-driven reader and a single ordered writer. The reader
stages each complete page in a durable SQLite spool, then commits its read count
and publishes a page notice in one Dex result. The writer drains the notices in
sequence, completes one POST per Step, and advances the written count only
after success. The last notice carries the final read count. The Flow completes
after the writer has confirmed that many writes. Dex retries transient failures
and the destination deduplicates retried writes by record number. If the source
fails permanently or exhausts its retries, the writer drains all previously
committed pages before reporting failure.

The old catalog's shutdown is external. The reader starts immediately and
never waits for the writer to catch up. Dex owns progress and scheduling.
SQLite holds export payloads so a slow destination cannot fill Dex's active
state or delay the reader. Run the worker on a host with persistent local disk
and reuse the same spool directory on restart. Keep the spool and Dex state
together for recovery.

## Build and run

Use Java 17 or later, Maven 3.9, and a compatible Dex Server. The build
resolves the released Dex Java SDK `1.45.2` and all runtime libraries from
Maven Central. This project was exercised with Dex Server `0.1.37`.

```sh
mvn package
```

With Dex Server running, set `DEX_SERVER_ADDRESS` to its gRPC address. The
default is `127.0.0.1:8801`. Start the worker with the provided catalog service
URL in its environment.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
export DEX_TEST_SERVICES_URL='<provided service base URL>'
java -jar target/catalog-migration.jar worker
```

Once the worker reports ready, use the controller from another terminal with
the same Dex address.

```sh
java -jar target/catalog-migration.jar start 2026-001 north
java -jar target/catalog-migration.jar status 2026-001
java -jar target/catalog-migration.jar wait 2026-001 30
```

- `start` prints the accepted Flow and run IDs. Repeating the same migration
  number and branch returns the same run. Using that number for another branch
  produces a conflict while Dex retains the run.
- `status` prints the Dex run status, export status, and both committed counts.
  The read count advances by page and the written count advances per record.
  Dex serves these counts even when the worker is offline.
- `wait` returns the current progress if its wait expires. A completed run
  also returns the final result with both counts. A failed run returns its
  error and last committed counts. Controller responses are JSON.

Set `MIGRATION_DATA_DIR` to choose the spool directory. It defaults to
`.migration` relative to where the worker starts. Run one worker process
against this spool and keep the directory across restarts. The spool retains
pages by Dex run ID. Size the disk for the total export data you keep and
retain the spool for as long as you need to resume or replay those runs.

A migration number is treated as an opaque identifier. Use a unique one per
migration. The identity guarantee available through the controller lasts as
long as Dex retains the run. Source availability enforces the old catalog
cutoff. The import can continue from staged pages after the cutoff.

## Validate the Flow definition

```sh
dexcli visualize src/main/java/library/migration/CatalogMigration.java --json --out target/CatalogMigration
```
