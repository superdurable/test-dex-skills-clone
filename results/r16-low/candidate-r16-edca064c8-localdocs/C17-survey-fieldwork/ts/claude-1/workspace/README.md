# Panel studies on Dex (TypeScript)

Two Flows, one controller.

- `FieldworkFlow` (`src/fieldwork-flow.ts`): one top-level Flow per fieldwork; **Flow ID = fieldwork number**, so it can be
  looked up, retried, and stopped by that number, and started by anyone. Starts the panel fieldwork (reference =
  `<fieldwork number>:<run id>`), polls the panel (backoff 1s..120s), handles a `stopFieldwork` RPC (stops at the panel,
  records `stopped`), and has a 30-day Flow timeout whose handler stops the panel fieldwork and records `timed_out`.
  Outcome is in the `fieldwork-outcome` Attribute (completed + count, failed, stopped, timed_out).
- `StudyFlow` (`src/study-flow.ts`): Flow ID = study number. `AdmitPanels` starts `FW-<study>-<panel>` for every panel
  (request id `study:<study>:<fieldwork>`, so retries are safe; ID reuse = allow if not running). A running fieldwork with
  the same panel+questionnaire is joined; with different details the panel is *not admitted* (never stopped, never counted).
  `MonitorFieldwork` reconciles every admitted fieldwork by describing it and reading its outcome. Full study closes when all
  admitted ended; quick study closes at ceil(panels/2) ended (or all admitted, if fewer), first stopping the rest through
  the fieldwork's stop RPC and waiting until they have ended. The report is the `study-record` Attribute (`report` field)
  and the Flow's output.
- `src/controller.ts`: HTTP controller (`npm start`, env `DEX_FLOW_SERVICE_ADDRESS` default `127.0.0.1:8801`, `PORT` default 8080,
  `DEX_TEST_SERVICES_URL` for the panel service).

| Request | Meaning |
| --- | --- |
| `POST /studies` `{studyNumber, questionnaire, kind: "full"\|"quick", panels: [...]}` | start a study (2–500 panels) |
| `GET /studies/:n` | state, per-panel progress |
| `GET /studies/:n/report` | report (409 until closed) |
| `POST /fieldwork` `{fieldworkNumber, panelId, questionnaire, requestId?}` | start/retry fieldwork directly |
| `GET /fieldwork/:n` | fieldwork state/outcome |
| `POST /fieldwork/:n/stop` | stop fieldwork |

Run: `npm install && npm start` (needs a Dex server, e.g. `dexcli dev`).
