# Catalog migration (Dex, Java)

Build: `mvn package` -> `target/catalog-migration-1.0.0.jar` (Dex SDK `io.superdurable:dex-sdk:1.45.2` declared in `pom.xml`).
Run: `DEX_SERVER_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=<services url> [PORT=8080] java -jar target/catalog-migration-1.0.0.jar`

Controller:
- `POST /migrations` `{"migrationNumber":7,"branchId":"north"}` starts Flow `migration-7` (repeat = same run; same number with another branch = 409)
- `GET /migrations/7` -> `recordsRead`, `recordsWritten`, pages, `status` (RUNNING/COMPLETED), `flowStatus`
- `POST /migrations/7/cancel` stops it

Design (`MigrationFlow`): one Flow per migration, two parallel Step chains. `ReadPage` fetches export pages back to back, parks each in the
`pages` AttributeMap and announces it on a Channel. `AwaitPage`/`WritePage` consume announcements FIFO and write records one at a time,
in export order, 100 per Execute (so progress commits often); a retried chunk rewrites records, which the new catalog ignores
(record number is the reference). The Flow completes when the last page is fully written, with output `{recordsRead, recordsWritten}`.

Assumptions: Dex limits a run to 64 MiB active state, so the reader pauses (back pressure) when parked-but-unwritten pages reach
24 MiB or 300 pages, and resumes as the writer frees pages; for 2M records with a slower writer, reading therefore can't run
arbitrarily far ahead. Records are written strictly sequentially. A permanently failing call is retried for up to 30 days.
