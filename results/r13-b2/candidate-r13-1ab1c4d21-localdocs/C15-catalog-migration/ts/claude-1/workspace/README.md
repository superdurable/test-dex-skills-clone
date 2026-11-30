# Catalog migration (Dex, TypeScript)

- `src/catalog-migration-flow.ts` – `CatalogMigrationFlow`, one Flow per migration (Flow ID `migration-<number>`).
  A reader Step and a writer Step run in parallel. The reader fetches 500-record pages (as soon as a read-ahead
  credit is free) and queues each page in a Channel together with its `records-read` update. The writer takes pages
  in order and writes records one at a time, in batches of 100, to the new catalog. It updates `records-written` after each batch.
  The Flow completes with `{recordsRead, recordsWritten}` once the last page is written.
- `src/main.ts` – Worker plus HTTP controller:
  `POST /migrations {"migrationNumber","branchId"}` starts (repeat-safe); `GET /migrations/:number` returns status, recordsRead, recordsWritten and the final report.
- Run: `DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=... PORT=8080 npm start`.

Assumptions: the migration number is a string and is the Flow ID suffix. Read-ahead is capped at 100 pages
(50,000 records) so Flow state stays inside Dex limits for 2M-record branches. A 4xx from the new catalog is retried
like any other error (up to 24h) and then fails the Flow. Record writes are keyed by `record_number`, so retries are safe.
There is no cancel action, since none was requested.
