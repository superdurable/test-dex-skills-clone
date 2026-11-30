# Survey fieldwork on Dex (Go)

Two Dex Flows plus a minimal HTTP controller.

* `FieldworkFlow` (`internal/fieldwork`) – one fieldwork on one panel. **Flow ID = fieldwork number**,
  so the fieldwork team (and other teams) look it up, retry and stop it by that number.
  Steps: start at the panel service (reference = `<flowID>/<runID>`), poll until it ends, record the outcome.
  RPCs: `GetFieldwork` (read-only), `StopFieldwork` (cancels tracking, stops it at the panel service, records `stopped`;
  a no-op for ended fieldwork). A 30-day Flow timeout with a timeout handler stops the fieldwork at the panel service and records `timed_out`.
* `StudyFlow` (`internal/study`) – **Flow ID = `study-<number>`**. Admits panels (starts `FW-<study>-<panel>`
  fieldwork), follows every admitted fieldwork by reading its run status/outcome, closes (full: all admitted ended;
  quick: ceil(n/2) ended or all admitted ended, then stops all fieldwork still going), and stores the report.
* `cmd/controller` – starts the Worker and serves:

| Action | Call |
| --- | --- |
| start study | `POST /studies {"studyNumber","questionnaire","kind":"full\|quick","panels":[...]}` |
| study state / report | `GET /studies/{n}`, `GET /studies/{n}/report` |
| start fieldwork directly | `POST /fieldwork {"fieldworkNumber","panelId","questionnaire"}` |
| look up / stop / retry fieldwork | `GET /fieldwork/{n}`, `POST /fieldwork/{n}/stop`, `POST /fieldwork/{n}/retry` |

Run: `DEX_TEST_SERVICES_URL=... DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 LISTEN_ADDR=127.0.0.1:8090 go run ./cmd/controller`
(optional `FIELDWORK_POLL_SECONDS`, `STUDY_POLL_SECONDS`, default 10). Local Dex: `dexcli dev`.

## Assumptions
* Fieldwork number of a study panel is `FW-<studyNumber>-<panelId>`; panel ids are unique within a study.
* "Same details" for joining an already running fieldwork = same panel id and questionnaire (then it is admitted and, in a quick study, also stopped when the study closes).
* Fieldwork stopped by someone else counts as ended and is reported with status `stopped`; a timed-out, closed-without-result or replaced run is reported as failed with a detail.
* The study tracks a fieldwork by its Flow ID and the run ID it claimed (the Go SDK has no run-ID-addressed reads); a newer run of that number is reported as failed/replaced.
* The study has no Flow timeout of its own; it ends because every fieldwork ends within 30 days.
* Dex Web summary/display RPCs (`GetDexSummary`/`GetDexDisplay`) are not implemented (no UI requested); `dexcli visualize` reports only those two diagnostics.
