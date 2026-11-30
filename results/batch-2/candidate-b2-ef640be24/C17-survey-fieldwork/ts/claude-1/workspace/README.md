# Study and fieldwork on Dex

- `src/fieldwork-flow.ts` – `FieldworkFlow` (Flow ID = fieldwork number); `startFieldwork()` sets the 30-day limit (Flow timeout + timeout handler). Everyone who starts fieldwork directly must use it.
- `src/study-flow.ts` – `StudyFlow` (Flow ID = `study-<number>`): starts all fieldworks, collects their ends through an RPC-fed Channel, closes by the full/quick rule, writes the report.
- `src/gateway.ts` – Client-side start/stop/lookup of fieldwork. `src/services.ts` – fixed-result panel service.
- `src/controller.ts` – `startApplication()` wiring and `StudyController` (start/read study and report, start/get/retry/stop fieldwork).
- `scripts/demo.ts` – end-to-end run against `dexcli dev` (verified: full, quick, rejected, direct start + stop).

Build: `npm install && npx tsc`. Run: `dexcli dev` (keep stdin open), then `node dist/scripts/demo.js`.
