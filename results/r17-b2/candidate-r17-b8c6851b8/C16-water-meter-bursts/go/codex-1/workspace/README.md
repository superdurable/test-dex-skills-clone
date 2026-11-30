# Smart water meter processing

The gateway submits readings to the Go controller. One Dex Flow ID per meter
allows one active run at a time. The first reading starts the run and later
readings go through a typed RPC to a durable FIFO Channel. A single chain of
Steps selects each reading, records consumption, checks for leaks, and commits
the completed count. Dex closes the run atomically when its Channel is empty
and continues draining if a publication wins that race. The controller retries
admission if the close wins.

Dex owns admitted work and per-run progress. A local SQLite database owns
completion receipts keyed by meter ID and sequence, including across Dex runs.
The provided consumption service owns consumption records and uses the same
reading identity for idempotency. Leak checks may be repeated if the service
executes a request whose result is lost before the receipt commits.

## Run locally

Go 1.24 or newer is required. Use a compatible Dex Server. For example,
`dexcli dev` v1.48.1 includes server-zd 0.1.37, which was used for verification.

```sh
go mod download
go build -o smartwater ./cmd/smartwater
```

If you need a local Dex Server, pick two free ports and a fresh state directory,
then wait for `dexcli dev` to report that it is ready.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir ./state/dex \
  --open=false --connectors-mcp=false
```

With `DEX_TEST_SERVICES_URL` set to the provided services' base URL, start the
controller and its Dex Worker together.

```sh
DEX_ADDRESS=127.0.0.1:18801 SMARTWATER_LISTEN=127.0.0.1:8080 \
  SMARTWATER_STATE_DIR=./state/app ./smartwater
```

The default Dex address is `127.0.0.1:8801`, the default controller address is
`127.0.0.1:8080`, and the default application state directory is `./state`.
Keep the application state directory across restarts. The controller uses
plaintext for the local Dex connection. Run one controller and Worker process
for this local deployment, and expose the HTTP listener only to trusted callers.

## Submit a reading and read progress

```sh
curl -fsS -X POST http://127.0.0.1:8080/readings \
  -H 'Content-Type: application/json' \
  -d '{"meter_id":"M-1001","sequence":7,"volume_liters":2.4}'

curl -fsS http://127.0.0.1:8080/meters/M-1001/progress
```

- `POST /readings` returns HTTP 202 after Dex accepts the reading or the
  completion receipt confirms earlier handling. HTTP 503 means admission is
  unconfirmed. Retry the same payload before sending the next reading for
  that meter. Use a new sequence number for each distinct reading.
- `GET /meters/{meterID}/progress` returns the latest retained run ID, its Dex
  status, and the count of distinct readings that finished both service calls
  in that run. It returns HTTP 404 when Dex has no retained run for the meter.
  Percent-encode the meter ID when constructing this URL.

The controller serializes overlapping admissions in the order their decoded
readings enter the controller. For wire-level ordering, the gateway submits
one reading at a time per meter and waits for acknowledgment, including any
retry. The gateway may submit readings for different meters concurrently.
Sequence numbers identify readings and may arrive out of numerical order.

Each provider Step retries with Dex backoff. If it exhausts a retry budget, a
durable timer reopens its retry cycle at the same reading and Step. Later
readings for that meter stay queued during a provider outage. A quiet meter
keeps only passive durable records. The SQLite receipt table grows by one row
per distinct completed reading.

## Source checks

```sh
go test ./... && go vet ./... && go build ./... && \
  dexcli visualize internal/meter/flow.go --json --out -
```

The application was exercised against the provided HTTP services and an isolated
Dex Server. The checks covered a 50-reading burst with descending sequence
numbers, observable mid-run progress, independent meters, late submissions,
duplicate deliveries, and resuming the same run after killing and restarting
its Worker with 11 readings committed.
