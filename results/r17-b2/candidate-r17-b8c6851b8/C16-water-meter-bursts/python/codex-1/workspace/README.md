# Smart water meter processing

A meter has one Dex Flow ID and at most one active run. The first reading starts
a run. Further readings enter a durable FIFO Channel through an RPC. Each
reading goes through AddConsumption and CheckForLeaks before the next reading is
taken. The leak Step commits the completed count and checks for an empty Channel
atomically. A concurrent enqueue either leaves work for the current run or is
retried against a new run.

Dex stores admission receipts by sequence for the latest run, including the
first reading. A gateway replay against that run is acknowledged without
queuing more work. The consumption reference remains stable across every run
and Step attempt. The leak service supplies no idempotency contract, so a lost
response, an interrupted Step commit, or a gateway replay after the receipt is
outside the latest retained run can cause another leak check. The completed
count is per run.

This controller assumes one active ingress instance per meter. Concurrent
requests are admitted in the order their validated bodies reach the controller.
Sequence numbers are identities, not a sort order. If admission is unconfirmed,
the gateway must retry the same reading before advancing that meter's stream.

## Run the controller

Install with Python 3.11 or newer.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install .
```

Point the controller at a ready Dex Server and set `DEX_TEST_SERVICES_URL` to
the origin for the two services in [SERVICES.md](SERVICES.md). The controller
runs the Dex Worker and the gateway HTTP endpoints in the same process.

```sh
.venv/bin/water-meter-controller --dex-address 127.0.0.1:8801 --port 8080
```

Submit a reading and then look up the meter's progress.

```sh
curl -fsS http://127.0.0.1:8080/readings \
  -H 'Content-Type: application/json' \
  -d '{"meter_id":"M-1001","sequence":7,"volume_liters":34.5}'

curl -fsS -G http://127.0.0.1:8080/progress --data-urlencode 'meter_id=M-1001'
```

- `POST /readings` returns HTTP 202 after Dex confirms admission. If the
  request fails with HTTP 503 or the response is lost, retry the same
  meter ID and sequence with the same volume.
- `GET /progress` returns `run_id`, `status`, and `completed` for the
  current or latest retained run. A meter without a retained run reports
  `idle` and zero. A new burst gets its own run ID and count.

Dex retries service errors at the failing Step. If its retry budget runs
out, a durable one-minute timer precedes a new retry cycle at that same
Step. Later readings of the affected meter stay queued.

## Check the source and package

```sh
mkdir -p .verify &&
dexcli visualize water_meters/flow.py --json --out .verify/meter \
  --python "$PWD/.venv/bin/python" &&
.venv/bin/python -c 'import json; assert json.load(open(".verify/meter.json"))["valid"]' &&
.venv/bin/python -m compileall -q water_meters &&
.venv/bin/python -m pip wheel --no-deps --wheel-dir .verify .
```
