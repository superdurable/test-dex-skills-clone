# Catalog migration (Dex, TypeScript)

`npm install && npm run build`, then run a Dex server and
`DEX_TEST_SERVICES_URL=... DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=8080 npm start`.

Controller (HTTP): `POST /migrations {"migrationNumber","branchId"}` starts (idempotent per number);
`GET /migrations/:number` returns status, recordsRead, recordsWritten, and the final result.

Design: one Flow `migration-<number>`. `ReadPage` (loop) and `WritePage` (loop) run in parallel; pages pass through a
durable Channel. The writer writes records one by one, in order, keyed by record_number. Reading pauses
(Timer) when 100 pages are buffered, to bound Flow state. The writer completes the Flow after the last page with the counts.

Assumptions: written count updates per page (500 records), not per record; migration number is unique per
Flow (reuse is rejected); one migration per branch; retries up to 7 days per step; no Flow timeout.
