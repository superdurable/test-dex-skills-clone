# Library catalog migration

One Dex Flow owns one migration number and branch. Its reader fetches the
cursor chain serially and durably spools each page before committing the read
count and advancing to the next cursor. Its writer processes one record per
Dex Step and waits for a successful response and a Dex commit before sending
the next record. A repeat uses the original record number. The Flow reports
success only after end of export and after the counts agree.

Dex owns migration identity, progress, and completion. SQLite on persistent
local disk owns the staged export payloads, which can exceed Dex's per-run
state limit if the reader gets far ahead. All workers serving the migration
must have access to the same local database. SQLite transactions make a page
available in full before Dex publishes its availability. A small page manifest
survives deletion of its records so an overlapping reader attempt cannot
reinsert a page. The writer reclaims each page after the last write in that
page has committed in Dex. Retries are per page for reads and per record for
writes. Exhausted retries fail the Flow and leave its committed counts visible.

## Run locally

Use Node.js 24 and a running Dex server compatible with the pinned
`@superdurable/dex` package. From this directory:

```sh
npm ci
npm run check
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

`npm run check` builds the TypeScript and validates the Flow graph with
`dexcli`. If you only need the build, run `npm run build`.

Set `DEX_TEST_SERVICES_URL` to the provided catalog base URL before starting.
The HTTP controller listens on loopback. Set `PORT=0` to let the OS choose a
free port. The app logs its address after the Dex Worker is registered. Keep the
same Dex server state and `MIGRATION_DATA_DIR` (default `.runtime/app`) across
restarts. Use durable storage with room for the largest expected unwritten
backlog. Successfully imported page payloads are deleted and SQLite reuses
the freed space. Page manifests and any failed run's staged backlog remain
in the spool.

## Controller

Start a migration:

```sh
curl -fsS http://127.0.0.1:3000/migrations \
  -H 'Content-Type: application/json' \
  -d '{"migrationNumber":"2026-001","branchId":"north"}'
```

The controller returns HTTP 202 with the migration number, branch, Dex Flow
ID, and run ID. Retrying the same number and branch returns the same run while
Dex retains it. Starting a different branch with that number returns HTTP 409.

Read its state during the migration or after it closes:

```sh
curl -fsS http://127.0.0.1:3000/migrations/2026-001
```

The state includes `status`, `exportComplete`, `recordsRead`, and
`recordsWritten`. `exportComplete` means the old catalog returned its final
page. A `completed` status means the new catalog acknowledged every record and
the two counts match. The Dex Flow's terminal output carries those counts
and the migration identity.

## Assumptions

- Migration numbers are globally unique business identifiers, represented as
  strings so leading zeros are preserved. Start is the only mutating librarian
  action specified.
- The old catalog owns its shutdown date. The reader advances as soon as each
  page is staged, and a finished export can continue draining after the
  shutdown. The migration has no overall Dex timeout.
- The export stays stable for a branch and its cursors during a migration. The
  new catalog owns duplicate detection by record number. An unacknowledged
  write may be retried with that same number before advancing the checkpoint.
