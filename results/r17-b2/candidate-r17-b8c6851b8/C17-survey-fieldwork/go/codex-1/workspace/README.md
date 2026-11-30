# Survey fieldwork

A study and a fieldwork job each have a top-level Dex Flow. A study dispatches one
admission Step per panel. Each admitted branch monitors the exact fieldwork run
it claimed and sends its outcome to the study coordinator. The coordinator
records progress and, for a quick study, requests stops in parallel once it
observes the quorum. The final report commits after all admissions and after
the remaining fieldwork outcomes are known.

A fieldwork Flow is the owner of the provider start, status checks and stop.
It stores the request atomically with admission and uses its Dex Run ID as the
provider start reference. A stop RPC records a durable command, and the
30-day Flow timeout wakes the same cleanup path. The fieldwork run remains
active through provider cleanup, so an application retry cannot start a newer
provider run while this run is stopping. Provider transport errors retry
through Dex. Business outcomes are stored on the closing run.

## Build and run

Use Go 1.24 or newer and a running Dex Server. The module pins released Dex Go
SDK v1.45.17 and all runtime libraries in `go.mod` and `go.sum`.

```sh
go build -o survey ./cmd/survey
export DEX_ADDRESS=127.0.0.1:8801
# DEX_TEST_SERVICES_URL is supplied by the panel service environment.
./survey worker &
survey_worker_pid=$!
```

Run the controller after the Worker prints `Survey worker ready`. Set
`DEX_ADDRESS` to your own Dex Server address. The Worker reads the panel
service base URL at startup. Its local cache defaults to `.dex-cache` and can
be set through `DEX_CACHE_DIR`.

Start a study and read its progress or report by study number.

```sh
./survey study-start - <<'JSON'
{
  "study_number": "1001",
  "questionnaire": "Customer experience questionnaire v1",
  "kind": "quick",
  "panels": ["north", "south", {"panel_id": "west", "fieldwork_number": "FW-EXISTING"}]
}
JSON
./survey study-get 1001
```

A panel ID supplied as a string receives fieldwork number
`FW-<study_number>-<panel_id>`. An object can supply a fieldwork number to claim
an existing matching job. Panel IDs and fieldwork numbers must each be unique
within a study. Repeating a study start with the same normalized request
returns its existing run. A study number identifies one study while Dex
retains it.

Start, inspect, stop, or retry fieldwork independently.

```sh
./survey fieldwork-start - intake-734 <<'JSON'
{
  "fieldwork_number": "FW-734",
  "panel_id": "north",
  "questionnaire": "Brand awareness questionnaire v2"
}
JSON
./survey fieldwork-get FW-734
./survey fieldwork-stop FW-734
./survey fieldwork-retry FW-734 retry-735
```

Reuse the operation ID for a resend and choose a new one for a deliberate
retry. A start joins an active run with matching request details. A retry
uses the last stored request and can start a new run once the previous run
has closed. A stop command acknowledges the durable request, and
`fieldwork-get` shows when the provider has confirmed that payments ended.
An optional run ID on the get or stop command targets that specific run.

When finished, stop the Worker started above with
`kill -TERM "$survey_worker_pid"`.

## Lifecycle decisions

- Fieldwork start, retry, and stop for a given number go through the
  application. The provider accepts status and stop calls by number, so Dex
  holds the active run until the provider's terminal status has been recorded.
- A fieldwork run's 30 days begin when Dex accepts it. The durable timeout
  wakes provider cleanup. A running Worker and a reachable panel service
  are required to carry out the stop.
- A failed or stopped fieldwork run counts as ended for quorum. A quick
  study uses the original panel count for its threshold. It requests
  stops after observing quorum, then confirms terminal outcomes before
  publishing the report. Panels that finish on their own before a stop
  takes effect retain their response count or failure. In a full study,
  stopped fieldwork is reported as a failure with its reason.
- Study reports are stored in Dex. Report availability follows the
  Server's closed-run retention setting, `retention.closedFlowDuration`.

## Checks

```sh
go test ./...
go vet ./...
dexcli visualize internal/survey/study.go --json --lint app --out -
dexcli visualize internal/survey/fieldwork.go --json --lint app --out -
```
