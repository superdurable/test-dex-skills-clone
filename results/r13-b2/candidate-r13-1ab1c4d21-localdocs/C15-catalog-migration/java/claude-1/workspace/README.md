# Catalog migration (Dex, Java)

Build: `mvn package`. Run: `DEX_SERVER_ADDRESS=host:port DEX_TEST_SERVICES_URL=... PORT=8080 java -jar target/catalog-migration-1.0.0.jar`
(local Dex: `dexcli dev --dex-port N ...`).

- `POST /migrations {"migrationNumber","branchId"}` starts (idempotent per number; Flow ID `migration-<number>`).
- `GET /migrations/<number>` returns status, recordsRead, recordsWritten, finished.

Design: one `CatalogMigrationFlow` per migration. A reader Step chain fetches pages and publishes each to a
Channel (committing recordsRead atomically); a writer chain consumes pages FIFO and writes records one by one
(idempotent by record_number), committing recordsWritten per 50 records. The Flow completes only after the last
page is fully written, with read == written, and returns the report as its output.

Assumptions: reader pauses only when >100,000 records are read-but-unwritten (keeps durable state bounded for 2M
records); retries are bounded to 6h per Step, after which the Flow fails; an HTTP error from either service is retried;
no cancel action was requested, so none exists.
