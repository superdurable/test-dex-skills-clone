# Fieldwork studies on Dex (Go)

- `process/fieldwork.go` – `FieldworkFlow`: one fieldwork job; Flow ID = fieldwork number (`FW-<study>-<panel>`).
- `process/study.go` – `StudyFlow`: full / quick study; Flow ID = `study-<number>`.
- `process/app.go` – Worker + Client wiring, start/read/stop helpers.
- `cmd/controller` – HTTP controller (env: `DEX_TEST_SERVICES_URL`, `DEX_SERVER_ADDRESS` default 127.0.0.1:8801, `CONTROLLER_ADDR` default 127.0.0.1:8090).

Endpoints: `POST /studies`, `GET /studies/{n}`, `GET /studies/{n}/report`, `POST /fieldwork`,
`POST /fieldwork/{fw}/retry`, `GET /fieldwork/{fw}`, `POST /fieldwork/{fw}/stop`.

Assumptions
- Study starts fieldwork as top-level fieldwork Flows (their own number, lookup, retry, stop). A running fieldwork with the same number and same panel/questionnaire is joined; with a different questionnaire the panel is reported failed.
- The study polls each running fieldwork's run status (3s, later 10s/30s intervals) and reads its result; fieldwork ended by anyone (stopped, failed) counts as ended.
- Fieldwork ends after 30 days via a Flow timeout handler that stops the panel fieldwork (recorded as stopped). A fieldwork whose start or status calls keep failing for an hour is stopped and recorded failed.
- Quick study "stopped" = fieldwork the study ordered stopped; those that ended meanwhile are listed as ended.
- Study reports are readable while Dex retains the closed run (7 days by default).
- Dex Web summary/display RPCs are not provided (no UI requested).
