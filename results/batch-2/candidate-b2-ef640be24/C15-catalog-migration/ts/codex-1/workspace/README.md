# Library catalog migration

One Dex Flow owns one migration number and branch. Starting the Flow launches a sequential page reader and an independent single writer. The reader commits each page and its read count together to a durable FIFO Channel, then immediately requests the next page. The writer takes one page at a time and commits one successful write and its count before moving to the next record. The reader places an end marker after the last page; only after the writer consumes that marker does the Flow return both totals. Counts are retained Attributes and can be read while the Flow is running or after it closes. There are no human actions beyond starting and viewing a migration.

The exported record number is the destination's idempotency reference. If a write succeeds but its Dex commit is lost, Dex retries that record before progressing; the destination must honor the stated duplicate-write contract. Export pages must be stable for a given branch and page number on retry, return records in their original order, and provide a strictly increasing next page number or null. Record numbers must identify records uniquely in the destination's idempotency scope. The adapter is responsible for preserving these contracts. A permanent failure exhausts the retry budget and fails the Flow rather than claiming completion. A page is limited to 500 records and the migration to two million; violation fails the Flow. The fixed services in `src/services.ts` return three records and fixed write success, without contacting external systems.

The queue can hold the entire unread backlog, so capacity and data size must be validated against the deployment's Dex Server and storage limits before a production migration. One record per Step gives a durable checkpoint and observable count per successful record, at the cost of substantial engine operations for two million records. No production-scale load test is included. Replace the stand-ins with bounded, cancellation-aware adapters before use with real catalogs; do not change the record reference on retry. Never reuse a migration number for a different request. The Flow ID is derived from that number and reuse is disallowed; a retry with the same start request attaches to the existing run.

## Run locally

Requires Node.js and a compatible Dex server and `dexcli`. Dependencies are pinned in the lockfile. In separate terminals:

```sh
npm ci
npm run build
npm run visualize
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

Use the server address printed by `dexcli dev` in each command below. Keep the worker running until migrations finish:

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
node dist/main.js worker
```

In another terminal:

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
node dist/main.js start migration-123 central
node dist/main.js state migration-123
node dist/main.js wait migration-123
```

`wait` has a 60-second client deadline; a timeout does not stop the migration. Repeat it or use `state`. The process uses `.dex-cache` by default; set `DEX_CACHE_DIR` to a separate writable directory for each concurrent process. Dex Server stores the authoritative state; the cache is disposable. Stop the worker with Ctrl-C. The command-line controller is a local demonstration, not an authenticated multi-user boundary.

The Flow and Step names, persistence schema, and payload formats are durable contracts for open runs. Keep them compatible when changing the code. `npm run visualize` generates the FDG 2.0 definition for Dex Web.
