# Survey fieldwork

The controller is a CLI for trusted researchers and fieldwork operators. A long-running Go worker handles both Dex flows. The only external business integration is the panel HTTP service in [SERVICES.md](SERVICES.md).

- A study number identifies one study. The study flow accepts 2–500 distinct panel IDs, starts or joins their independently addressable fieldwork flows, and stores its report in Dex. It reconciles the claimed fieldwork runs in bounded parallel batches. A quick study freezes the set of ended panels at the first observation that meets the threshold, requests stops for the rest, and waits for the actual outcomes. A panel that ends naturally during cleanup goes in the ended list. A full study includes every panel. Failures and stops count as terminal outcomes.
- A fieldwork number identifies a top-level Dex flow. Each run has an immutable panel and questionnaire. The flow starts the panel job with a stable reference, then uses a durable timer to poll and a channel to wake on stop requests. A separate durable deadline timer starts from Dex acceptance and can stop the panel even if its start is delayed. Either route to stopping calls the panel API and persists its terminal result. Step retries handle transient service failures. A fieldwork retry uses a new panel reference and starts a new Dex run after the previous run closes. The new run retains prior terminal outcomes so a study can still read the run it claimed.
- Study-generated fieldwork numbers are deterministic. If one already exists with the same panel and questionnaire, the study joins that run. A number with different input is recorded as a fieldwork failure and the study never stops it. A 30-day expiry or operator stop counts as an ended panel. A full report records it as a failure with the reason `fieldwork stopped`. A quick report lists its fieldwork number under `stopped_fieldwork_numbers`.

## Run locally

Use Go 1.26.5 and a compatible Dex server. The Go module pins the released Dex SDK to v1.45.16 and the released Blob Cache package to v0.1.2.

If you already have a Dex server, use its gRPC address. For a fresh local stack, choose two free ports and run Dex in its own terminal.

```sh
mkdir -p .run
dexcli dev --open=false --connectors-mcp=false --dex-port 8901 --web-port 8902 \
  --zd-data-dir "$PWD/.run/dex-data" --server-log-folder "$PWD/.run/server-logs"
```

Build the controller and leave a worker running in another terminal. It reads the provided panel base URL from `DEX_TEST_SERVICES_URL`. Use the gRPC address Dex actually reports on startup.

```sh
mkdir -p .run
go build -o .run/surveyctl ./cmd/surveyctl
export DEX_ADDRESS=127.0.0.1:8901
.run/surveyctl worker
```

## Controller commands

Set `DEX_ADDRESS` in the command terminal as well, or pass `-dex-address HOST:PORT` before the subcommand. The default is `127.0.0.1:8801`. File arguments accept either a JSON file or `-` for stdin.

```sh
.run/surveyctl start-study - <<'JSON'
{"study_number":"S-1001","questionnaire":"Which package do you prefer?","kind":"quick","panels":["north","east","south"]}
JSON
.run/surveyctl study S-1001
.run/surveyctl report S-1001
```

`study` returns the study status and the fieldwork numbers for every panel. A report is readable once the study completes. `report` exits with a pending message while the study is running or stopping.

```sh
.run/surveyctl start-fieldwork - <<'JSON'
{"fieldwork_number":"FW-2001","panel_id":"north","questionnaire":"Which package do you prefer?"}
JSON
.run/surveyctl fieldwork FW-2001
.run/surveyctl stop-fieldwork FW-2001
.run/surveyctl fieldwork FW-2001
.run/surveyctl retry-fieldwork FW-2001 PREVIOUS_RUN_ID
```

Start and stop return acceptance. Check `fieldwork` for the latest run ID and provider outcome. Retry takes the ID of the terminal run and reuses its panel and questionnaire. Repeating the same retry while its result is current returns the same new run ID.

## Verification

```sh
go test ./...
go vet ./...
mkdir -p .run/definitions
dexcli visualize internal/survey/study.go --json --lint app --out .run/definitions/study
dexcli visualize internal/survey/fieldwork.go --json --lint app --out .run/definitions/fieldwork
```

Add `--flow-rendering-dir "$PWD/.run/definitions"` at Dex startup to load the generated graphs. The worker checks panel status on a durable two-second timer. Deadline verification can use Dex's timer skip operation on the `EnforceDeadline` step with condition ID `fieldwork-deadline` while a test panel is running.
