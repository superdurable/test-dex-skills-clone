# Parking meter → treasury ledger sync (Dex, TypeScript)

One sync agreement = one `ParkingExportFlow` (Flow ID = agreement ID) covering a fixed number of exports.

- `src/flow.ts` – the process (Steps, state, operator RPCs).
- `src/services.ts` – fixed-result stand-ins for the meter takings and the treasury ledger.
- `src/controller.ts` – `AgreementController`: `startAgreement`, `exportNow`, `skipNextExport`, `retryFailedExport`, `skipFailedExport`, `getAgreementState`.
- `src/main.ts` – wiring (Registry, Worker, Client, controller).
- `src/demo.ts` – acceptance scenario against a running Dex Server.

Run: `npm install && npm run build`, start `dexcli dev`, then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 npm run demo` (use the address `dexcli dev` prints).
`npm run visualize` runs the FDG analyzer (needs TypeScript 5.x, not 7).

## Design
- `AwaitExportSlot(n)` races a 6-hour Timer, "export now", and "skip next". It then starts export `n` (or counts it skipped) **together with** `AwaitExportSlot(n+1)`, so a slow export never shifts the rhythm, and an operator request restarts it (the next slot is a fresh wait).
- `CollectTakings` sums takings since the meter cursor (cursor lock) and carries the sum in the Step input; `BookExport` books it with the fixed reference `<agreementId>:export:<n>`. Retries re-book the same amount and reference, so the ledger sees one booking. Each has 3 attempts, a 2-hour limit, and a failure route to `RecordExportFailure`.
- `RecordExportFailure` stores the export number and the reason; `AwaitOperatorDecision` waits on a per-export, per-failure Channel key, so each failed export is decided on its own while later exports continue. Retry resumes at the failing stage (collect or book) with the same amount.
- `MarkExportResolved` (short lock on the counters) counts booked/skipped exports and completes the Flow when all are done.

## Notes
- The next 6-hour Timer starts when the previous slot commits, so the rhythm can lag by milliseconds per slot, never by export duration.
- Skipping a *failed* export drops its already summed takings from the books (the meter cursor has moved on); that is the operator's explicit choice.
- A pending "export now"/"skip next" request blocks a second one until it is consumed.
