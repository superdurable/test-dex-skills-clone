# Study fieldwork on Dex (Go)

- `flows/fieldwork.go` – `FieldworkFlow`: one fieldwork, Flow ID = fieldwork number. Starts the panel fieldwork (reference = Flow ID + run ID), polls on a durable Timer, stops on the `StopFieldwork` RPC, ends itself after 30 days (Flow timeout handler plus an in-Flow deadline), records the outcome, reports to its study when one started it.
- `flows/study.go` – `StudyFlow` (Flow ID `study-<number>`): admits panels (starts `FW-<study>-<panel>`; a running fieldwork with different panel/questionnaire = not admitted), monitors via reports plus a 30 s reconcile of each claimed run, closes full/quick, stops remaining fieldwork for quick studies. Report: RPC `GetStudyReport`, Attributes (readable after close while retained).
- `cmd/controller` – HTTP controller (see header of `main.go`): `POST /studies`, `GET /studies/{n}[/report]`, `POST /fieldwork`, `GET /fieldwork/{n}`, `POST /fieldwork/{n}/stop`, `POST /fieldwork/{n}/retry`.

Run: `DEX_ADDRESS=localhost:8801 DEX_TEST_SERVICES_URL=... LISTEN_ADDR=:8080 go run ./cmd/controller` (needs a Dex server, e.g. `dexcli dev`).

Assumptions: fieldwork number is `FW-<studyNumber>-<panelId>`; "same details" = same panel and questionnaire; a fieldwork that closes without a recorded outcome counts as failed; study report stays readable while Dex retains the closed run (7 days default).
