# Survey studies

The TypeScript worker registers two top-level Dex Flows. The study owns the
questionnaire, panel roster, quorum, and report. Fieldwork owns one provider
run, its stop commands, and its 30-day deadline. The panel service owns the
external status and respondent payments.

- The study fans out durable panel-start Steps. Each starts a fieldwork Flow
  with a stable request ID, records the exact run it claimed, and watches
  that run in batches. A single coordinator consumes starts and terminal outcomes.
- Full studies collect all outcomes. Quick studies record quorum, dispatch
  stops to unfinished runs, and close after their outcomes are confirmed.
  A panel that finishes while the stop is in flight still contributes its
  result. A failure counts toward quorum. A manual stop or expiry that
  reaches the study before quorum counts as an ended fieldwork without a
  response count.
- Fieldwork uses its Dex run ID as the stable panel-service start reference.
  Its Stop RPC and 30-day Dex timeout wake the same cleanup path. Cleanup
  calls the provider, including when the initial start has an uncertain
  outcome. A retry is a new run of the same fieldwork number, with a new
  reference and a new deadline. A study tracks its original attempt.
- The controller is a single trusted local HTTP process.
  It calls the supplied service directly through `DEX_TEST_SERVICES_URL`.

## Run

Use Node.js 22 or 24, `dexcli`, and the supplied panel service. If you
already have a Dex server, set `DEX_SERVER_ADDRESS` to its gRPC address.
To run an isolated local server, choose free ports and a private state directory.

```sh
npm ci
npm run build
npm run visualize
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .local/dex \
  --server-log-folder .local/dex-logs --connector-config-dir .local/connectors \
  --connectors-mcp=false --open=false
```

Start the controller in a second terminal with `DEX_TEST_SERVICES_URL` exported.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=8080 npm start
```

The controller listens on loopback. It uses `127.0.0.1:8801` and port
`8080` by default. The provider poll interval defaults to 15 seconds and the
study reconciliation interval to 5 seconds. Set `PANEL_POLL_SECONDS` and
`STUDY_POLL_SECONDS` to positive whole seconds to change them. These settings
do not change the 30-day deadline. Reports live in Dex and follow the server's
closed-run retention policy.

## Controller

Send and receive JSON. Use URL-encoded numbers in paths. The panel list
contains 2 to 500 distinct panel IDs. Study-generated fieldwork numbers use
the reserved `FW-S-` prefix and appear in the study state.

| Method and path | Body and result |
| --- | --- |
| `GET /health` | Reports readiness after the worker registers. |
| `POST /studies` | `{"studyNumber":"S-101","questionnaire":"Example survey","kind":"quick","panels":["north","south","west"]}`. Returns an accepted run ID. |
| `GET /studies/{studyNumber}` | Returns the study phase, panel numbers, claimed runs, and observed outcomes. |
| `GET /studies/{studyNumber}/report` | Returns 202 while pending and 200 with the report once closed. |
| `POST /fieldwork` | `{"fieldworkNumber":"FW-101","panelId":"north","questionnaire":"Example survey"}`. Returns an accepted run ID. |
| `GET /fieldwork/{fieldworkNumber}` | Returns the latest run ID, status, and any response count or stop reason. |
| `POST /fieldwork/{fieldworkNumber}/stop` | Requests a stop on the observed run. Returns 202 when accepted and 200 when it has already ended. |
| `POST /fieldwork/{fieldworkNumber}/retry` | `{"runId":"<latest ended run ID>"}`. Start a fresh run using the same panel and questionnaire. |

Starts and retries return 202 when Dex accepts the run. Replay a start with
the same payload or retry with the same predecessor run ID to recover its
accepted run while it is still the latest. A stop is asynchronous. Read the
fieldwork status to confirm payment cleanup. A stop is accepted once the
fieldwork number is registered in Dex, including while the provider start is
pending.

The quick-study cutoff uses the terminal outcomes that Dex has observed.
Report rows retain the original roster order. Provider completions racing
cleanup are included as ended panels. Manual stops, expiry, and failed
fieldwork count as ended without a response count.

The 30-day timeout schedules a provider stop through the worker. Dex retains
that work if the worker or panel service is unavailable at the deadline.
Confirmation waits until the service can process the stop.
