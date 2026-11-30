# Smart water meter processing

A meter has a stable Dex Flow ID and at most one active run. The first reading starts a run. Further readings enter a durable FIFO Channel through `EnqueueReading`. One Step takes a reading, then two separate Steps record consumption and check for leaks. If a service is unavailable, Dex retries that phase while retaining the reading and queued work. After a successful leak check, Dex commits the completed count and atomically closes the run if its Channel is empty. If a publish wins the race with closing, the run continues and handles it. If closing wins, the controller retries admission and can start a new run.

The controller is the gateway's single ingestion endpoint. For a meter, arrival order is the order complete, valid HTTP requests enter the controller's admission queue. It serializes admissions for that meter only. The sequence number identifies a reading and plays no part in sorting. The gateway retries the same payload after an unconfirmed result and resolves that reading before advancing that meter following an admission outage. Assume a meter ID and sequence always identify the same immutable reading.

The completed count is for the current or most recent retained run. It counts a reading after both calls succeed. Quiet meters have only retained Dex history and no active work. Dex retains start and enqueue request IDs within its normal replay windows. A later resend outside those windows can run again. Consumption uses a stable reference across retries and runs. The leak endpoint provides no idempotency key or lookup, so an ambiguous service response or a lost Dex commit can cause a repeat leak check. The leak check is treated as a repeatable evaluation.

## Run

Use Go 1.24 or newer and a Dex Server compatible with the released Go SDK pinned in `go.mod`. Build and point the Worker and controller at your Dex gRPC address. Set `DEX_TEST_SERVICES_URL` to the supplied base URL before starting the binary.

```sh
go build -o ./watermeter-server ./cmd/watermeter
./watermeter-server -dex 127.0.0.1:8801 -listen 127.0.0.1:8080
```

The controller binds to loopback by default and assumes a trusted gateway and operator. For a private local Dex instance, run `dexcli dev` with free `--dex-port` and `--web-port` values and a dedicated `--zd-data-dir`.

## Use the controller

```sh
curl -i http://127.0.0.1:8080/readings \
  -H 'Content-Type: application/json' \
  --data '{"meter_id":"M-1001","sequence":7,"volume_liters":12.5}'

curl http://127.0.0.1:8080/meters/M-1001/progress
```

- `POST /readings` returns HTTP 202 with `flow_id` and `run_id` after Dex confirms durable acceptance. It returns 400 for invalid readings and 503 when acceptance is unconfirmed. On 503 or a lost response, retry with the same meter ID, sequence, and volume.
- `GET /meters/{meter_id}/progress` returns `flow_id`, `run_id`, `status`, `completed`, and, after a reading has finished, `last_completed_sequence`. It returns 404 when the meter has no retained run and 503 when Dex is unavailable. URL-encode the meter ID as a path segment.

Run `./check.sh` to check formatting, the Go build, and Dex's Flow diagnostics.
