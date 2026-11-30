# Survey fieldwork on Dex (TypeScript)

- `src/fieldwork-flow.ts` – `FieldworkFlow`: one fieldwork on one panel; Flow ID = fieldwork number. Starts the panel with reference `<flowId>:<runId>`, polls, `requestStop` RPC, ends itself after 30 days (stops the panel). Starting an ended fieldwork again starts a new run (new reference).
- `src/study-flow.ts` – `StudyFlow`: starts a top-level `FieldworkFlow` per panel (stable request id `study:<n>:<fw>`, joins one already running), watches each, and closes when all (full) or ceil(n/2) (quick) ended; quick stops the rest and reports ended panels + stopped fieldwork numbers. `FW-<study>-<panel>` is the fieldwork number.
- `src/main.ts` – controller (HTTP): `POST /studies`, `GET /studies/:n`, `GET /studies/:n/report`, `POST /fieldwork`, `GET /fieldwork/:fw`, `POST /fieldwork/:fw/stop`, `POST /fieldwork/:fw/retry`.

Run: `DEX_FLOW_SERVICE_ADDRESS=<dex grpc addr> DEX_TEST_SERVICES_URL=... PORT=8080 npm start`.

Assumptions: a closed study's Flow stays open (no active Steps) so the report stays readable past Dex's 7-day closed-run retention; panel poll interval 10s (`FIELDWORK_POLL_MS`); a fieldwork that cannot be started/watched counts as failed; a stopped/timed-out fieldwork in a full study is reported as "stopped"; fieldwork not found when stopping is stopped at the panel directly (covers stop-before-start).
