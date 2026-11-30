# Parking treasury sync (Dex, TypeScript)

One `ParkingSyncFlow` per agreement (`src/parking-sync-flow.ts`), controller in `src/main.ts`.
Build: `npm i && npm run build`. Run: `DEX_FLOW_SERVICE_ADDRESS=host:port PORT=8080 DEX_TEST_SERVICES_URL=... npm start`.

Controller (JSON over HTTP):
- `POST /agreements {agreementId, totalExports, intervalSeconds?}` start (default 21600 s = 6 h)
- `GET /agreements/:id` state: status, exportsDone, booked, skipped, failedAwaitingDecision[{exportNumber, reason}]
- `POST /agreements/:id/run-now`, `POST /agreements/:id/skip-next`
- `POST /agreements/:id/failures/:n/retry|skip`
