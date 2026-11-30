# Survey fieldwork

The study Flow starts one independently tracked fieldwork attempt per panel. A branch
claims a specific attempt by its stored fieldwork number, panel, and questionnaire,
then polls that attempt's Dex status and reads its outcome. A durable channel delivers
the first terminal outcomes to the study. Full studies wait for every panel. Quick
studies commit their cutoff at the first ceiling-half of terminal outcomes, request
stops for the other attempts, and publish the final report after those attempts settle.

Each fieldwork attempt starts the panel service with a stable reference and polls on
Dex Timers. A stop command or the 30-day Dex Flow timeout schedules provider cleanup.
Cleanup settles any uncertain start before the attempt closes and confirms the
provider's final status. An operator retry creates another attempt under the same
business number. Earlier attempts remain individually addressable.

The panel service owns fieldwork execution and payments. Dex owns study state,
attempt identity, deadlines, and the report.

## Run locally

Use Go 1.25 or newer and a Dex Server compatible with Go SDK v1.45.16. Point
`DEX_TEST_SERVICES_URL` at the supplied panel service. If you already have
a Dex Server, pass its gRPC address to the controller.

```sh
make build
.run/surveys -dex 127.0.0.1:8801 -listen 127.0.0.1:8080
```

To run an isolated local Dex Server, choose available ports and a new state
directory. For example, if ports 18801 and 18802 are free, use the following
in a separate terminal, then pass `-dex 127.0.0.1:18801` to the controller.

```sh
mkdir -p .run
dexcli dev --open=false --connectors-mcp=false --dex-port 18801 --web-port 18802 \
  --zd-data-dir .run/local-dex --server-log-folder .run/local-dex-logs
```

Study and fieldwork lookups use retained Dex records. Set closed-run retention
to cover the period during which researchers need reports and operators need
attempt history. For studies that can run 30 days, keep child runs for at least
that long so the study can reconcile after a worker outage.

## Controller

All request bodies and responses are JSON. A successful write returns HTTP
`202` and the Dex `flow_id`. Read the job to see its progress or outcome.

| Method and path | Operation |
| --- | --- |
| `POST /studies` | Start a study with `study_number`, `questionnaire`, `kind` and 2–500 distinct panel IDs in `panels`. |
| `GET /studies/{number}` | Read the study status and each panel’s fieldwork number. |
| `GET /studies/{number}/report` | Read the final report. Returns `202` with `{"status":"pending"}` while the report is being prepared. |
| `POST /fieldwork` | Start independently with `fieldwork_number`, `panel_id` and `questionnaire`. |
| `GET /fieldwork/{number}` | Read the latest attempt, including its deadline and outcome. Add `?attempt=N` for a specific attempt. |
| `POST /fieldwork/{number}/stop` | Request a provider stop. Add `?attempt=N` to target a specific attempt. |
| `POST /fieldwork/{number}/retry` | Retry a closed attempt with `{"request_id":"a-unique-retry-key"}`. Replay the same key to recover the same admission. |

```sh
api=http://127.0.0.1:8080

curl -sS "$api/studies" -H 'Content-Type: application/json' \
  -d '{"study_number":"ST-42","questionnaire":"Customer survey","kind":"quick","panels":["north","south","west"]}'
curl -sS "$api/studies/ST-42"
curl -sS "$api/studies/ST-42/report"

curl -sS "$api/fieldwork" -H 'Content-Type: application/json' \
  -d '{"fieldwork_number":"FW-42","panel_id":"north","questionnaire":"Customer survey"}'
curl -sS "$api/fieldwork/FW-42"
curl -sS -X POST "$api/fieldwork/FW-42/stop"
# Read the fieldwork again and wait for a terminal status before retrying.
curl -sS "$api/fieldwork/FW-42/retry" -H 'Content-Type: application/json' \
  -d '{"request_id":"FW-42-retry-1"}'
```

## Business rules and assumptions

- Study numbers identify one study. The controller treats an identical start
  as a replay. Fieldwork numbers identify the same panel and questionnaire
  across attempts. The study generates a stable fieldwork number per panel
  and claims the original attempt when an independent start already supplied
  the same details. If the number belongs to different details, the study reports a panel failure.
- Completed and failed attempts both count toward the quick cutoff. A
  previously stopped attempt also counts as terminal. In a full report,
  a stopped attempt appears as failed with its stop reason. A quick report
  includes natural outcomes that arrive while stops are being applied.
- Fieldwork expires 30 days after Dex admits the attempt. A Worker calls the
  provider to end payments. If all Workers are offline at the deadline, Dex
  queues cleanup for the next available Worker. Cleanup also requires the
  provider to be reachable.
- The provider stops by fieldwork number. A retry normally waits ten seconds
  before issuing a new provider start so earlier stop calls can drain.
  This relies on the documented short provider call duration.
- Stop accepts a fieldwork number after its Dex admission, including while
  its provider start is pending. A stop on an unknown number returns `404`.

Run `make check` to build the binary, verify formatting and Go packages,
and validate both Flow graphs with `dexcli` and `jq`.
