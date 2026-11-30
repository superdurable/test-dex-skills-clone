# Catalog migration (Dex, Java)

One Flow run (`migration-<number>`) migrates one branch. `MigrationFlow` has two parallel Steps:

- `ReadExportPage` fetches a page (500 records), publishes it to the `export-pages` Channel, bumps `records-read`,
  and schedules the next page in the same commit. It never waits for the writer.
- `WriteMigratedPage` consumes pages FIFO, writes records one per call (record number = reference), bumps
  `records-written`, and on the last page checks written == read and completes with `MigrationReport`.

Failure after bounded retries goes to `RecordReadFailure` / `RecordWriteFailure` (status set, Flow fails).

Controller (`MigrationController`, JDK HttpServer; the only user action is start):
- `POST /migrations` `{"migrationNumber":7,"branchId":"north"}` -> 202 (idempotent per number)
- `GET /migrations/7` -> status, recordsRead, recordsWritten, readComplete

Run: `dexcli dev`, then `DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 mvn -q compile exec:java -Dexec.mainClass=com.library.migration.MigrationController`.
Check graph: `dexcli visualize src/main/java/com/library/migration/MigrationFlow.java --lint app`.
