# Panel studies

## Process model

A study has one Dex Flow per study number. It starts all panel admissions in parallel and records which fieldwork runs it admitted. Each fieldwork number has an independent top-level Dex Flow with at most one active run. A request with matching panel and questionnaire can join an active run. Different details result in a conflict. The study pins the run ID at admission.

The fieldwork Flow uses a stable panel-service reference for each start, polls with a durable Dex timer, and commits the terminal outcome before closing. A stop RPC queues a durable command. The 30-day Flow timeout queues the same cleanup path. Cleanup confirms the provider outcome before the run closes. Start, poll, and stop Steps serialize through a Dex lock so a replacement run can begin only after the current run's provider work settles.

The study reconciles admitted runs in bounded batches and records terminal results. Full studies wait for every admitted run. Quick studies use half the original panel count, rounded up, capped at the admitted count. At the threshold, they request stops on the remaining pinned runs and publish a report once those runs settle. Each admission and stop request has its own Dex Step and retry boundary.

## Run locally

Use Node.js 22 or later and a compatible Dex Server. Install and build with `npm ci` and `npm run build`. Set `DEX_TEST_SERVICES_URL` to the provided panel service and run `npm start`. The process prints its PID and starts both the HTTP controller and the Dex Worker.

| Environment variable | Default |
| --- | --- |
| `DEX_TEST_SERVICES_URL` | Required. See [SERVICES.md](SERVICES.md). |
| `DEX_SERVER_ADDRESS` | `127.0.0.1:8801` |
| `CONTROLLER_HOST` | `127.0.0.1` |
| `CONTROLLER_PORT` | `8080` |
| `DEX_BLOB_CACHE_DIR` | `.dex/blob-cache` |
| `PANEL_POLL_MS` | `5000` |
| `STUDY_POLL_MS` | `2000` |

`npm run verify` renders the two Flow definitions with `dexcli` and builds the application. Report availability follows the Dex Server's closed-run retention setting.

## Controller

| Method and path | Request and response |
| --- | --- |
| `POST /studies` | Send `studyNumber`, `questionnaire`, `kind` (`full` or `quick`), and `panels`. Returns 202 with the study run ID. |
| `GET /studies/{studyNumber}` | Returns the phase, panel counts, and report when available. |
| `GET /studies/{studyNumber}/report` | Returns the report with 200, the in-progress state with 202, or a terminal run without a report with 409. |
| `POST /fieldwork` | Send `fieldworkNumber`, `panelId`, `questionnaire`, and `requestId`. Returns 202 with the admitted run ID, or 409 for conflicting active details. |
| `GET /fieldwork/{fieldworkNumber}` | Returns the latest run, original fieldwork request, and progress or outcome. |
| `POST /fieldwork/{fieldworkNumber}/stop` | Queues a stop and returns 202. If the run already ended, returns its state with 200. Read the fieldwork outcome to confirm the stop. |
| `POST /fieldwork/{fieldworkNumber}/retry` | Send a new `requestId` to start the latest request's details again after it ends. An identical active request joins the active run. |
| `GET /health` | Returns 200 after the controller starts listening. |

Numbers are strings. URL-encode them when placing them in paths. Panels can be listed by ID or as objects with `panelId` and an explicit `fieldworkNumber`. For example:

```json
{
  "studyNumber": "1001",
  "questionnaire": "Customer feedback",
  "kind": "quick",
  "panels": ["north", {"panelId": "south", "fieldworkNumber": "FW-1001-south"}]
}
```

## Assumptions

- By default, the fieldwork number is `FW-{studyNumber}-{panelId}`. Panel IDs and fieldwork numbers are each unique within a study. Teams use the controller for fieldwork starts, so Dex has the original questionnaire and panel to compare at admission.
- A manual or deadline stop is terminal and counts toward a quick study's threshold. A quick report lists stopped fieldwork numbers separately. A full report lists stops as failures and includes the reason.
- The deadline starts when Dex accepts the fieldwork run. Ending payments requires a reachable Worker and panel service. If either is unavailable at the deadline, Dex resumes cleanup when they recover. An accepted stop can precede the panel-service start.
- Repeating a study start with the same normalized payload returns its retained run. Use the same fieldwork `requestId` to replay a start while it is the latest start for that number, and a fresh one for a new attempt.
