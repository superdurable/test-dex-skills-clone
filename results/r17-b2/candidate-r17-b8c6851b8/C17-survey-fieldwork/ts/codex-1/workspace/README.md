# Panel studies

A Study flow fans out one admission step per panel. Each step starts a top-level Fieldwork flow or claims an existing run with the same panel and questionnaire. The study stores the specific Dex run IDs and reconciles their terminal status. A different request using the same active fieldwork number is reported as not admitted. The study's collector is the sole writer of its progress and report.

A Fieldwork flow stores its request when Dex admits the start. It uses a stable reference for the panel service's start call, then polls with durable Dex timers. The stop RPC records a request and wakes the flow. The 30-day Dex timeout sends the same kind of durable stop signal. The flow waits for the initial start call to settle and confirms the panel service's terminal status before closing, so a retry can use the same fieldwork number safely.

A quick study enters its stopping phase at the original panel count divided by two, rounded up. It requests a stop on each unresolved admitted run and on any remaining admissions as they arrive. It publishes its report after reconciling the stops. A run that finishes naturally before the panel service applies a stop is listed among the ended panels. A full study and a quick study with too few admissions wait for all admitted runs to end.

## Run locally

Use Node.js 22 or 24 and a compatible Dex server. In one terminal run `dexcli dev`, then run these commands in a second terminal with the provided `DEX_TEST_SERVICES_URL` in the environment.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

Run `npm run verify` to compile the application and validate both Dex flow graphs.

The controller listens on loopback by default. It and the Dex worker run in one process. State and reports are stored in Dex and are available for the server's configured run retention. The fieldwork status poll defaults to 5 seconds and the study reconciliation poll to 2 seconds. Override with positive whole-second durations expressed in milliseconds in `PANEL_POLL_MS` and `STUDY_POLL_MS`.

## Controller

| Method and path | Input or result |
| --- | --- |
| `POST /studies` | Accept a study. See example below. |
| `GET /studies/{studyNumber}` | Read the request, Dex run status, panel progress, and final report when available. |
| `GET /studies/{studyNumber}/report` | Read the final report. Returns HTTP 202 while still in progress. |
| `POST /fieldwork` | Accept a standalone job. Body fields are `fieldworkNumber`, `panelId`, `questionnaire`, and optional `requestId`. |
| `GET /fieldwork/{fieldworkNumber}` | Read the request, run status, stop request, and outcome. An optional `runId` query parameter selects an earlier run. |
| `POST /fieldwork/{fieldworkNumber}/stop` | Request a stop on the current run. An optional JSON body with `runId` pins the request to a specific run. |
| `POST /fieldwork/{fieldworkNumber}/retry` | Start a fresh run with the stored request of a terminal run. Optional JSON fields are `runId` for the source run and `requestId` for safe resends. |
| `GET /health` | Check worker readiness. |

Starts and stops return HTTP 202 with the Dex run ID, and callers can read the current state to see when work finishes. A direct start with matching details joins an active run. A conflicting active request returns HTTP 409. For a fieldwork start or retry that may be resent, supply a unique `requestId` and reuse it on the resend. Supply a new one for each deliberate restart. Dex deduplicates against the latest run of a fieldwork number.

```sh
curl -sS http://127.0.0.1:3000/studies \
  -H 'Content-Type: application/json' \
  -d '{
    "studyNumber": "S-1001",
    "questionnaire": "customer-satisfaction-v1",
    "kind": "quick",
    "panels": [
      {"panelId":"north","fieldworkNumber":"FW-1001-north"},
      {"panelId":"south","fieldworkNumber":"FW-1001-south"}
    ]
  }'

curl -sS http://127.0.0.1:3000/studies/S-1001/report
```

Panel IDs and fieldwork numbers must each be unique within a study. Each entry supplies its fieldwork number, so it can refer to independently started work. Teams use the controller to start and stop fieldwork, which gives Dex the request details it needs for admission. A stop requires an accepted Dex run and can be queued while its panel-service start is still pending. Study numbers identify one study during Dex retention. A provider failure, deadline stop, or stop requested by the fieldwork team counts as an ended job. Full reports record non-completions as failures with their reason. The quick study's stop list contains fieldwork confirmed stopped during its stopping phase by a quick-study request. The deadline is measured from Dex accepting the fieldwork run. Actual payment cessation requires an available worker and a successful panel service call.
