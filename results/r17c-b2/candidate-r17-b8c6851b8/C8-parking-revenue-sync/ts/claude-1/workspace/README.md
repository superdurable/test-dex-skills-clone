# Parking takings sync (Dex, TypeScript)

`npm install && npm run build`, then `DEX_FLOW_SERVICE_ADDRESS=<dex host:port> DEX_TEST_SERVICES_URL=<url> PORT=8080 npm start`.

One Flow (`ParkingSyncFlow`) per agreement; Flow ID = agreementId.

Controller (JSON):
- `POST /agreements {agreementId,totalExports}` start (idempotent per agreementId)
- `GET /agreements/:id` exports done/skipped/started, next due time, failed exports awaiting a decision, finished
- `POST /agreements/:id/export-now` / `skip-next` – counts as the next export, 6h rhythm restarts now
- `POST /agreements/:id/failed-exports/:n/retry|skip` – per failed export (409 = lock busy, call again)

Design / assumptions:
- Schedule step races a Timer (anchored to start + k*6h, so slow exports never shift it) against an operator control Channel; each export runs as its own parallel Step (3 attempts, ledger reference `<agreementId>:export:<n>`, so booking is exactly-once).
- After 3 failed tries a recovery Step records export number and ledger reason, then waits on a per-export Channel for retry/skip. Other exports continue.
- "Done" = booked; skipped exports are counted separately. The agreement completes when booked+skipped = total and no failure is pending.
- Skipped periods are not merged into the next export (takings are keyed by export number in the meter service).
- Control calls issued after the last export started are rejected; one published just before may stay unused.
- Late schedule (Worker down) catches up by starting overdue exports immediately.
