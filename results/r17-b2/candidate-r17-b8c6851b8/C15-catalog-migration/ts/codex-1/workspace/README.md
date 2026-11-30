# Library catalog migration

Each migration number identifies one Dex Flow for a single branch. The Flow
runs an export reader and an ordered catalog writer concurrently. The reader
follows the export cursors and commits one page at a time. The writer consumes
committed pages in sequence, sends one record at a time, and checkpoints
confirmed writes in small batches. Dex owns both progress counters and the
final result.

A durable spool holds immutable export pages. It can hold a full branch export
even when the writer falls far behind, so the reader never waits for the
writer. Retrying an export step reuses an already saved page. Retrying a write
uses the original record numbers, which the destination deduplicates. The
writer finishes the Flow only after it encounters the end of the export and
its confirmed count equals the committed read count.

## Run locally

Use Node.js 22 or 24 and a Dex Server compatible with
`@superdurable/dex` 1.45.17. Install and build from this directory.

```sh
npm ci
npm run build
```

Use an existing Dex Server by setting `DEX_SERVER_ADDRESS`. To run a
separate local server, choose two free ports and a dedicated state directory.
For example, with 18801 and 18802 free, run this in a separate terminal.

```sh
dexcli dev -open=false -connectors-mcp=false -dex-port 18801 -web-port 18802 -zd-data-dir "$PWD/.data/dex-dev"
```

Keep `DEX_TEST_SERVICES_URL` set to the supplied catalog services address.
Set the same Dex address in the worker and controller terminals. The
application data directory defaults to `.data` under the working directory.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
node dist/worker.js
```

In another terminal with the same environment, use the controller commands
below. Each prints JSON to stdout. `start` returns the Flow and Run IDs,
`status` reads the persisted counts and lifecycle state, and `wait` reports
the final counts or exits with an error if the run fails.

```sh
npm run migration -- start 2026-001 north
npm run migration -- status 2026-001
npm run migration -- wait 2026-001
```

## Operational assumptions

- A migration number is unique across branches. Repeating the same number
  and branch returns the original run while Dex retains it. Using the same
  number for a different branch is an error.
- The old system enforces its own switch-off date. The reader starts
  immediately and follows the opaque cursors as fast as the service
  returns them. Once the export is complete, the writer can drain the saved
  pages after switch-off. If the old system rejects a page request with a
  permanent error before then, Dex reports the migration as failed.
- The live counters show committed progress. Reads commit by page and
  writes commit after each batch of up to 20 acknowledged records. A failed
  attempt can replay part of a batch. The destination deduplicates those
  requests by record number, and new records are applied in export order.
- Keep `MIGRATION_DATA_DIR/spool` on durable storage across restarts, with
  capacity for a full export for each migration. Workers serving the same
  runs must share this directory on a filesystem with atomic hard links.
  The application retains the pages. Remove them only once the run has
  completed successfully and recovery from that spool is no longer needed.
