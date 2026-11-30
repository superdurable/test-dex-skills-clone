# Survey fieldwork

Researchers start and read studies. Fieldwork operators independently start, read, retry, and stop fieldwork by number. A minimal HTTP controller and a Dex pull Worker run in one Go process. The controller assumes a trusted internal caller. The Worker calls the provided panel service directly over HTTP.

## Flow model

- A study fans out admission Steps and tracks each accepted attempt by its immutable Flow ID. Admission compares the panel and questionnaire on any active attempt. Per-panel Steps reconcile terminal Dex status, while one study Step records the outcomes and decides when to close. Quick studies issue stop requests for outstanding admitted attempts and wait for their terminal results before publishing the report.
- A fieldwork-number Flow serializes reservations and remembers the result of each logical start. It durably launches a new fieldwork attempt only when the previous one is terminal. The released Go SDK targets the latest run for reads and RPCs, so each attempt has a unique Flow ID to keep study reads and stops attached to that attempt.
- A fieldwork attempt starts the panel service with a stable reference, polls using durable Timers, and consumes stop commands through a Channel. Its 30-day Dex timeout requests provider cleanup through the same path. The attempt records the final provider result when it closes. While the provider is unavailable, cleanup retries and the attempt stays open.

A full study waits for all admitted attempts. A quick study starts cleanup when the number of ended admitted attempts reaches half the listed panels, rounded up. If that threshold is unreachable, it closes when all admitted attempts have ended. A quick report is ready after cleanup confirms the final state of each outstanding attempt.

## Run the controller and Worker

Use Go 1.24 or newer. Build with the release versions in `go.mod` and `go.sum`.

```sh
go build -o survey ./cmd/survey
: "${DEX_TEST_SERVICES_URL:?Set the provided panel service base URL}"
export DEX_ADDRESS=127.0.0.1:8801
./survey
```

`DEX_ADDRESS` is the address of a running Dex FlowService. The controller listens on `127.0.0.1:8080` by default. Set `SURVEY_LISTEN` to change the listener or `SURVEY_CACHE_DIR` to change the local Dex blob cache directory. The controller and Workers can restart against the same Dex state. The panel service owns payments and its live results. Dex owns admissions, attempt identity, commands, and the study report.

Run `./scripts/check.sh` to check formatting, vet and compile the app, and generate all three FDG 2.0 definitions using `dexcli`. It places the executable and definitions under `build/`. Set `SURVEY_DEFINITIONS_DIR=build/definitions` when starting that executable to publish the definitions to Dex.

## HTTP controller

| Method and path | Request or result |
| --- | --- |
| `GET /healthz` | Worker readiness |
| `POST /studies` | Start a full or quick study. Returns its study number and Dex run ID. |
| `GET /studies/{number}` | Study phase, Dex status, per-panel progress, and any closed report |
| `GET /studies/{number}/report` | Closed report. Returns HTTP 409 while the report is unavailable. |
| `POST /fieldwork` | Start or join independent fieldwork. Requires a fieldwork number, panel ID, questionnaire, and reference. |
| `GET /fieldwork/{number}` | Latest attempt and its observed status or outcome |
| `POST /fieldwork/{number}/retry` | With `{"reference":"retry-1"}`, reuse the latest attempt's details. A terminal attempt can be reopened as a fresh attempt. |
| `POST /fieldwork/{number}/stop` | With `{"reference":"stop-1"}`, durably request a stop for the selected attempt. |

Writes return HTTP 202 after Dex accepts the request. Read the corresponding GET endpoint to see its progress. An independent start with different details from a reserved or active attempt returns HTTP 409. The same conflict in a study is recorded in `not_admitted`.

```sh
curl -sS http://127.0.0.1:8080/studies \
  -H 'Content-Type: application/json' \
  -d '{
    "study_number": "S-1001",
    "questionnaire": "How often do you buy this product?",
    "kind": "quick",
    "panels": [
      {"panel_id": "north", "fieldwork_number": "FW-1001-north"},
      {"panel_id": "south", "fieldwork_number": "FW-1001-south"}
    ]
  }'
curl -sS http://127.0.0.1:8080/studies/S-1001/report

curl -sS http://127.0.0.1:8080/fieldwork \
  -H 'Content-Type: application/json' \
  -d '{
    "fieldwork_number": "FW-2001",
    "panel_id": "west",
    "questionnaire": "How often do you buy this product?",
    "reference": "start-1"
  }'
curl -sS http://127.0.0.1:8080/fieldwork/FW-2001
curl -sS http://127.0.0.1:8080/fieldwork/FW-2001/stop \
  -H 'Content-Type: application/json' -d '{"reference":"stop-1"}'
# Wait for GET /fieldwork/FW-2001 to show a terminal status before retrying.
curl -sS http://127.0.0.1:8080/fieldwork/FW-2001/retry \
  -H 'Content-Type: application/json' -d '{"reference":"retry-1"}'
```

## Business assumptions

- Direct fieldwork callers use this controller. The panel service sees a number and provider reference and cannot tell the controller which questionnaire a client outside Dex requested.
- Panel matching uses the exact panel ID and questionnaire string. Within a study, panel IDs and fieldwork numbers are each distinct. Omit a fieldwork number to derive one from the study number and panel ID.
- A study number identifies one study. Resubmit the same document to replay the start. For an independent action, keep its reference across retries of the HTTP request and use a fresh reference for an intentional new action. An operator stop can target a reserved attempt before it reaches the panel service. A number with no reservation returns HTTP 404.
- A failed, timed-out, or independently stopped attempt counts as ended for a quick study. Full reports list these as failed and retain the reason when available. In a quick report, a candidate that finishes before its stop takes effect appears in the ended list.
- The 30-day deadline begins when Dex starts the attempt. The Worker must be running and able to reach the panel service to confirm the stop. The cleanup path retries provider errors until it confirms that payments have ended. Study reports are readable for the Dex Server's configured closed-run retention period.
