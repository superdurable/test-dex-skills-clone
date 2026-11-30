# Catalog migration (Dex, TypeScript)

- `src/migration-flow.ts` – `CatalogMigrationFlow`, one Flow per migration (ID `catalog-migration-<number>`).
  `ReadExportPage` loops over export pages (500 records) and publishes each to a FIFO Channel;
  `WriteRecordsToNewCatalog` runs in parallel, consumes pages in order and writes one record per call
  (reference = record number). It completes the Flow after the last page with `{recordsRead, recordsWritten}`.
- `src/controller.ts` – `startMigration`, `getProgress` (read/written counters), `getFinalReport`.
- `src/services.ts` – fixed-result stand-ins for the old export and the new catalog.
- Run: `dexcli dev`, then `npm run build && node dist/main.js <server address>`.
