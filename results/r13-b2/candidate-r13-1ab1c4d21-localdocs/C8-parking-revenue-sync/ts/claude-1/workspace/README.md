# Parking takings → treasury ledger sync (Dex, TypeScript)

- `src/flow.ts` — `ParkingTreasuryFlow` (one Flow per agreement; Flow ID = agreement ID).
- `src/services.ts` — calls to the provided services (`DEX_TEST_SERVICES_URL`).
- `src/main.ts` — controller: Worker + Client + HTTP API.

Run: `npm i && npm run build`, start `dexcli dev` (e.g. `--dex-port 38801 --web-port 38802`), then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:38801 PORT=8080 npm start`.

HTTP API (JSON):
- `POST /agreements {agreementId,totalExports}` start
- `GET /agreements/:id` state: exportsDone, booked, skipped, nextDueAt, inProgress, failedAwaitingDecision[{exportNumber,reason,decision?}]
- `POST /agreements/:id/run-next-now`, `POST /agreements/:id/skip-next`
- `POST /agreements/:id/exports/:n/retry` | `/skip`

Design: a scheduler Step waits on a Timer to the next due time and starts the export as a parallel Step, so a
slow export never delays the rhythm (due time advances by exactly 6h). Run-now/skip are RPCs under one state
lock that count as the next export, cancel the waiting scheduler and restart it 6h from now. Booking reference
is `<agreementId>:export:<n>`, so retries and repeats book once. An export retries 3 times, then a recovery
Step records the reason; a per-export Channel carries the operator's retry/skip decision (claimed once under the lock).
The Flow completes after the last export when nothing is running or awaiting a decision.

Assumptions: first export is 6h after start; timers are whole seconds; skipping/running-now the last
export ends the schedule; the controller retries RPC lock conflicts briefly (≈3s) then answers 503.
