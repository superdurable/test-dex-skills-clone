# Meter readings on Dex

- `src/meter-flow.ts` — the process. One `MeterFlow` run per meter (Flow ID `meter-<meterId>`).
  `ReceiveReading` → `AddConsumption` → `CheckForLeak` → loop. `CheckForLeak` closes the run with
  `forceCompleteIfChannelsEmpty`, so a reading that arrives at the same moment is never lost and an idle meter has no run.
  A reading whose service call keeps failing parks in `HoldFailedReading` until an operator retries or skips it.
- `src/services.ts` — the two external services as fixed-result functions.
- `src/process.ts` — Worker + Client wiring. `src/controller.ts` — `MeterController` (submit reading, retry, skip, read progress) and a demo.
- Progress: `getMeterProgress` RPC (`handledReadings`, `waitingReadings`, `status`) and the `handled-readings` Attribute in Dex Web.

Run: `npm run visualize`, `dexcli dev --flow-rendering-dir build/fdg`, then `npm start`.
Check: `npm run check`.
