# Catalog migration (Dex, TypeScript)

- `src/migration-flow.ts`: `CatalogMigrationFlow`, one Flow per migration (Flow ID `catalog-migration-<number>`).
  A reader Step loop fetches export pages and queues 100-record chunks on a durable Channel; a writer Step loop
  writes chunks one record at a time in export order, concurrently with reading. The last chunk completes the Flow
  with `{recordsRead, recordsWritten}`.
- `src/main.ts`: Worker plus HTTP controller. `POST /migrations {"migrationNumber","branchId"}` starts (idempotent);
  `GET /migrations/:number` returns `status`, `recordsRead`, `recordsWritten`.
- Run: `DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=... PORT=8080 npm start`.
