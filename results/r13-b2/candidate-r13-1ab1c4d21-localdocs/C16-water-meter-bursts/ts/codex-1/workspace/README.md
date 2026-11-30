# Water meter readings

A gateway submits readings over HTTP. A Dex Flow ID derived from the meter ID has one active run at a time. The first reading enters as start input. A transactional RPC appends subsequent readings to a durable FIFO Channel. The controller serializes admission per meter in delivery order and releases its in-memory entry when admission drains. Deploy a single ingress owner per meter if partitioning the controller across replicas.

Each reading passes through separate Dex Steps for consumption and leak detection. Consumption uses the JSON tuple of meter ID and sequence as its stable reference. After leak detection returns successfully, Dex commits the progress update and attempts to close only if the Channel is empty in that same commit. If the Channel has work, a single next Step takes its oldest reading. A publication that races with closing either joins that run or is submitted to its successor. New readings wake quiet meters by starting a new run.

Dex retries service errors while preserving the accepted queue and reading in progress. The consumption service deduplicates the external write. The app treats leak detection as a repeatable check. A lost response or Step commit can cause Dex to repeat it. Meter ID and sequence identify an immutable reading. Dex deduplicates gateway retries within its retained request window for the latest run. An older replay can be checked again, but its consumption is still applied only once.

## Run locally

Use Node.js 24 and a compatible Dex Server. Install and compile from this directory.

```sh
npm ci
npm run build
```

Set `DEX_TEST_SERVICES_URL` to the provided service base URL. Set `DEX_SERVER_ADDRESS` to the Dex gRPC address or leave it at `127.0.0.1:8801`. The controller binds to `127.0.0.1:8080` by default. Use `HOST` or `PORT` to change the bind address, or use `PORT=0` to select a free port and read the address from startup output.

```sh
npm start
```

If you need a local Dex Server, start `dexcli dev` with unused `--dex-port` and `--web-port` values, a dedicated `--zd-data-dir` under this directory, and `--open=false --connectors-mcp=false`. Point the app at the gRPC address that it prints. Wait until Dex reports readiness before starting the app. The controller and Worker share one process and shut down on SIGINT or SIGTERM.

## Controller API

Submit one reading as it reaches the controller.

```sh
curl -sS http://127.0.0.1:8080/readings \
  -H 'Content-Type: application/json' \
  -d '{"meter_id":"M-1001","sequence":7,"volume_liters":12.5}'
```

A `202` with `flow_id` and `run_id` acknowledges durable admission. Submit the same meter ID, sequence, and volume again if the acknowledgment is lost. This assumes the gateway retains unacknowledged submissions and replays them in delivery order after an ingress restart. Within one controller, deliveries are ordered when their complete JSON bodies reach the admission method. Sequence numbers serve as reading identifiers.

```sh
curl -sS --get http://127.0.0.1:8080/progress --data-urlencode 'meter_id=M-1001'
```

Progress reports `done` and `last_sequence` from the latest retained run. The count advances only after both services succeed. A new run starts at zero. A meter without a retained run returns `404`.

Run `npm run graph` to render the Dex Flow Definition Graph as JSON.
