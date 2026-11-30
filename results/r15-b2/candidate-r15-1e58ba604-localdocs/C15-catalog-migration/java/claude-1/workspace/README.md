# Catalog migration (Dex, Java)

One `MigrationFlow` per migration (Flow ID `migration-<number>`, one branch each).
- **Reader chain** (`ReadPages`): one export page per Execute, published to the `export-pages` Channel in the same commit as the counters and next cursor. Never waits for the writer, except back pressure (below).
- **Writer chain** (`AwaitPage` -> `WriteRecords`): single sequential chain, so the new catalog receives records in export order; 100 records per Execute, each keyed by `record_number` (repeats ignored by the new catalog, so retries are safe).
- Completes (`forceComplete`) only when the last page is written and `recordsRead == recordsWritten`; output `{migrationNumber, branchId, recordsRead, recordsWritten}`.
- Counts are Attributes (`records-read`, `records-written`, ...), read by the controller with no Worker needed.

Run: `dexcli dev` (or any Dex server), then
`DEX_TEST_SERVICES_URL=... DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 mvn -q compile exec:java`
- `POST /migrations` `{"migrationNumber":7,"branchId":"north"}` — start (idempotent per number; 409 if the number belongs to another branch)
- `GET /migrations/7` — status, recordsRead, recordsWritten, pages, readingFinished, failure

Assumptions: reading pauses only when 300 pages (150k records) are read but unwritten, because a Flow run holds at most 1000 pending messages / 64 MiB; progress of writing is visible every 100 records. A permanent 4xx from either service fails the migration (`FAILED`, reason in `failure`); transient errors retry for up to 24 h. No Flow timeout (the switch-off date was not given).
