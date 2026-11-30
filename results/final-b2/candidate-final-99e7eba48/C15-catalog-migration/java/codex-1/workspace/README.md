# Library catalog migration

A Java 17+ application using the released `io.superdurable:dex-sdk:1.44.0` and Dex CLI 1.48.0. One `MigrationFlow` owns one migration number and one branch. The controller provides the only requested user operations: start and read state; `waitForCompletion` also exposes the terminal result. There are no other user actions or UI.

## Model and assumptions

The export is a stable ordered snapshot for the branch, with sequential, repeatable page numbers, at most 500 records per page, an explicit last-page flag, and no empty non-final pages. Record numbers uniquely identify records at the destination and retries with the same number are ignored. Migration numbers are globally unique and never reused, including after failure. An accepted duplicate start with the same migration number and branch is idempotent; a different request using that number conflicts. The old-system cutoff is operational: the reader runs as quickly as sequential page access allows, without a modeled date or cancellation.

The first Step initializes durable attributes and starts two branches. The reader fetches one page at a time, atomically enqueues it and advances the read count, then immediately fetches the next page. The writer consumes the FIFO page queue, stores its current page, and performs one idempotent write per Step, advancing the written count only after success. A final page is the end marker. Completion follows the last write and reports both counts. The queue can hold up to 4,000 pages for two million records; deployment must provision Dex storage for the actual record sizes and backlog. The active page is removed after use. No external store or connector is needed for the requested fixed-result substitutes.

Page reads have a 70-second Step and heartbeat budget with five attempts; record writes have a 30-second Step budget and five attempts. Exhausted retries fail the Flow, so operators can inspect it in Dex Web. A real adapter must impose its own request timeout within these budgets and preserve the stated idempotency and stable export assumptions. A failed migration cannot currently be resumed by this controller. The fixed write function always succeeds and has no real side effect, so this demo does not establish real catalog idempotency or measure production throughput. It intentionally performs one durable Step per record; capacity and throughput at two million records have not been load tested.

## Run locally

Start Dex in one terminal:

```sh
dexcli visualize src/main/java/library/MigrationFlow.java --schema-version 2.0 --json --out definitions/migration
dexcli dev --open=false --flow-rendering-dir definitions
```

Set `DEX_SERVER` to the address printed by `dexcli dev` (normally `127.0.0.1:8801`). In a second terminal run the worker and start a migration:

```sh
DEX_SERVER=127.0.0.1:8801 mvn compile exec:java -Dexec.mainClass=library.Main -Dexec.args='start M-123 central'
```

Leave that process running while the migration runs. In another terminal read progress:

```sh
DEX_SERVER=127.0.0.1:8801 mvn exec:java -Dexec.mainClass=library.Main -Dexec.args='state M-123'
```

The `worker` command keeps a worker running without starting a migration. `MigrationController` can also be embedded in another Java process. Counts can initially be absent until the first Step commits. The state command reads counts together and then reads Flow status separately, so status may advance between those reads. The terminal output and durable counts remain readable after completion. Dex Web supplies management and diagnostics; this example has no authentication boundary and is intended for local use.

`FixedServices` returns a deterministic 1,003-record, three-page export for any branch, and a successful write response. Replace these two functions with real integrations only when their contracts, credentials, and operational requirements are known.

Run the source checks with `./check.sh`. The CLI's JSON definition is generated in `definitions/`. The Worker and Client share a local `.dex-cache`; provision separate cache directories for independent production processes.
