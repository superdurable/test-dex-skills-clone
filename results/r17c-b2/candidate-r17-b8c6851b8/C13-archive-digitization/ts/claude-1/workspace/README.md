# Archive digitization (Dex, TypeScript)

One `DigitizationFlow` per collection (Flow ID `digitization-<collectionId>`). Two parallel Step chains, `ProcessOcrBox`
and `ProcessColorCorrectionBox`, each loop box 1..N; per box: 1-minute Timer (not before box 1), then one service call with
reference `<flowId>:<kind>:<box>`. The done count commits with the box, so a restart never redoes a finished box (and the
service ignores a repeated reference anyway). The flow completes when both kinds are completed or stopped.

Run: `npm ci && npm run build && DEX_FLOW_SERVICE_ADDRESS=<dex addr> DEX_TEST_SERVICES_URL=... PORT=8080 npm start`

Controller:
- `POST /digitizations {"collectionId","boxCount"}` start (boxCount 1..2000)
- `POST /digitizations/:id/stop {"kinds"?: ["ocr"|"color-correction"]}` stop all (default) or given kinds
- `GET /digitizations/:id` per kind: `boxesDone`, `totalBoxes`, `state` (running|completed|stopped), `stoppedEarly`, `note`

Assumptions: stop applies to both kinds unless `kinds` is given; a stop during the 1-minute pause takes effect when the
pause ends. A service failing for 7 days on one box stops that kind early (note records the error). Default Dex address 127.0.0.1:8801.
