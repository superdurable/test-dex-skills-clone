# Catalog migration

Each migration number identifies one Dex Flow for one branch. Start supplies both identifiers. The controller exposes start, status, and wait commands.

Dex starts an export Step loop and one ordered writer. Each export Step fetches one cursor page, saves it to a durable spool, then commits the read count, the next cursor movement, and a page ticket together. The reader advances as soon as a page commits. Page tickets use consecutive groups of 500 pages in a ChannelMap to stay below Dex's per-channel queue limit even if writes fall far behind.

The writer consumes each page in sequence and posts its records serially. Dex checkpoints the written count after each batch of up to 20 records. Retries reuse the same page and record numbers. The destination's record-number deduplication makes a replay safe after an acknowledged write whose Dex checkpoint was lost. The final page ticket marks the end of the export. The writer checks the two counts before returning the completion report.

Dex owns migration identity, counters, and scheduling. The filesystem spool owns immutable export pages, since a full branch can exceed Dex's active-state budget. Store the spool on a durable local volume, preserve it across Worker restarts, and use the same path for any replacement Worker. Keep the pages while a run may need recovery. Spool files for retired runs may be removed once recovery is no longer needed.

## Run locally

Use JDK 17 or newer, Maven, and a compatible Dex Server. This project uses the released Maven Central package `io.superdurable:dex-sdk:1.45.2`.

```sh
mvn package dependency:build-classpath -Dmdep.outputFile=target/classpath
```

If you need a local server, choose two free ports and use a new state directory. For example, if ports 18801 and 18802 are free, run this in a separate terminal.

```sh
dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir .dex-runtime/server -open=false -connectors-mcp=false
```

Set `DEX_SERVER_ADDRESS` to the server address printed by Dex and make sure `DEX_TEST_SERVICES_URL` is set to the URL supplied with the catalog services. In the worker terminal, run the following and wait for the readiness message.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
java -cp "target/classes:$(cat target/classpath)" library.migration.Main worker
```

In another terminal, point the controller at the same Dex Server.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
app() { java -cp "target/classes:$(cat target/classpath)" library.migration.Main "$@"; }

app start MIG-001 north
app status MIG-001
app wait MIG-001
```

The commands print JSON. `start` returns the Flow and Run IDs. Repeating start with the same migration number and branch returns the existing run while Dex retains it. Reusing the number for another branch is rejected during retention. `status` returns the latest committed counts, whether the export has finished, and the Dex run status. The read count advances page by page and the write count advances in batches. `wait` returns the final report, or a nonzero exit status with Dex's terminal failure information.

The Flow definition graph can be validated from source.

```sh
dexcli visualize src/main/java/library/migration/CatalogMigration.java --json --out target/CatalogMigration
```

## Operating assumptions

- The old system provides a stable cursor sequence for a branch. The shutdown date is managed externally. Start the migration before that date. The writer can continue from saved pages after the old system goes offline.
- Migration numbers identify a single branch and should be assigned once. The only librarian action that changes the migration is starting it.
- The worker uses a local filesystem that supports hard links and directory fsync. Set `DEX_RUNTIME_DIR` to a durable directory with room for the entire export. It defaults to `.dex-runtime`. Use the same directory for replacement workers and for any workers serving the same migrations. Dex's own state also needs to persist across restarts.
- Acknowledged writes can be retried after an interrupted batch. The destination preserves the original result for a repeated record number.
