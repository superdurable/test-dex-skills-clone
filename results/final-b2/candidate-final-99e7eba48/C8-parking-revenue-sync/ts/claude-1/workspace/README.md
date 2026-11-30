# Parking treasury sync (Dex, TypeScript)

- `src/flow.ts` – `ParkingTreasurySyncFlow` (process, Steps, operator RPCs)
- `src/services.ts` – takings and ledger stubs returning fixed results
- `src/controller.ts` – `ParkingSyncController`: start, export now, skip next, retry/skip failed export, status, wait for end
- `src/demo.ts` – end-to-end run (`npx tsc && DEX_FLOW_SERVICE_ADDRESS=<dexcli dev server> node dist/demo.js`)

Check: `npx tsc --noEmit`; `dexcli visualize src/flow.ts --schema-version 2.0 --json --out <dir>` (valid). TypeScript is pinned to 5.x because the analyzer fails on 7.

## Assumptions
- One run is one agreement; `totalExports` is the start input; Flow ID = agreement ID.
- Takings windows are export-number markers (no wall clock): export n sums takings after the last export that closed a window, up to n. A skipped next export closes no window, so its takings roll into the following export. A failed export skipped by the operator is deliberately not booked.
- Ledger reference = `<flowId>:export-<n>`; the same on every try and operator retry.
- 3 tries per export (method timeout 2h each). Concurrent exports run as parallel Steps, so a slow export never moves the 6h timer.
- "Done" = booked + skipped (next-export skip or failed-export skip). Operator RPCs return `accepted`/`rejected: …` strings; each failed export takes one decision.
- Authorization of operators is not modelled (no UI/auth requested).
