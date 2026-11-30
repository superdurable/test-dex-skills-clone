# City archive digitization (Dex, TypeScript)

- `src/digitization-flow.ts`: `DigitizationFlow`, one Flow per collection (`digitization-<collectionId>`).
- `src/main.ts`: Worker + minimal HTTP controller. Env: `DEX_FLOW_SERVICE_ADDRESS`, `DEX_TEST_SERVICES_URL`, `PORT`.
- API: `POST /digitizations {collectionId, boxCount}`; `POST /digitizations/:id/stop {kinds?: ["ocr"|"color"]}`; `GET /digitizations/:id` (done, status, stoppedEarly per kind).

Design: two independent loop Steps (OCR, color) run in parallel; each does one box per Execute, preceded by a 60 s durable Timer (also woken by stop).
Service reference = `<flowId>:<kind>:<box>`, so retries/restarts never redo a box. Progress is committed per box, so a restart resumes at the next unfinished box.
Stop sets a per-kind flag read before each new box; the box in progress finishes. The Flow completes when both kinds ended.

Assumptions: box count is supplied by the caller (max 2000); stop applies to both kinds unless `kinds` is given; a box failing for 4 h of retries ends that kind as stopped (`stopReason: "failure"`); one run per collection (restarting the same collection attaches to the existing run); service box numbers are 1-based.
Run: `npm i && DEX_FLOW_SERVICE_ADDRESS=<dex addr> npm start`.
