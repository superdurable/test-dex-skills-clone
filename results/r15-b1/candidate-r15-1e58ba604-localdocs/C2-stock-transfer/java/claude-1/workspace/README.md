# Warehouse transfer (Dex, Java, SDK io.superdurable:dex-sdk 1.45.2)

Run: `DEX_TEST_SERVICES_URL=... DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 mvn -q compile exec:java`
- `POST /transfers` `{transferId?, product, source, destination, quantity, note?}` -> 202 `{transferId}` (same transferId = same transfer)
- `GET /transfers/{id}` -> `{status: IN_PROGRESS|COMPLETED|REFUSED|FAILED, stage, detail}`
Test knob: `STAGE_RETRY_SECONDS` (default 3600) shortens the per-stage retry window.
