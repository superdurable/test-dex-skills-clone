# Water meter processing

Each meter has a stable Dex Flow ID. Its first reading starts a run, and later
readings enter a durable FIFO Channel through the controller. The controller
admits requests for a meter in gateway arrival order. It releases its per-meter
lock when the last admission call leaves.

Dex records consumption, then runs leak detection in a separate Step. After
both calls succeed, it commits the completed count and attempts to close the
run atomically against the Channel. A queued reading keeps the run going.
If a close wins the race with a new reading, the controller can start a new
run. Quiet meters have no active run.

Consumption uses a stable reference derived from the meter ID and sequence.
The leak service is treated as a repeatable evaluation, with at-least-once
calls if a service response or a Dex checkpoint is lost.

## Run

Use Python 3.11 or newer. With a Dex Server ready and
`DEX_TEST_SERVICES_URL` set, run:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python controller.py --dex-address 127.0.0.1:8801 --port 8080
```

Use the address of your running Dex Server. The controller starts a Dex
Worker and opens its HTTP listener once the Worker registers.

```sh
curl -fsS http://127.0.0.1:8080/readings \
  -H 'Content-Type: application/json' \
  -d '{"meter_id":"M-1001","sequence":7,"volume_liters":3.5}'

curl -fsS http://127.0.0.1:8080/meters/M-1001/state
```

`POST /readings` returns HTTP 202 with the Flow ID, Run ID, and sequence after
Dex accepts the reading. A 503 means admission is unconfirmed. The gateway
can retry the same payload. `GET /meters/{meter_id}/state` returns the latest
retained run's ID, lifecycle status, and `completed_readings`. The count
starts at zero for each run and increases after each successful leak check.
The endpoint returns 404 when there is no retained run.

To validate the Flow definition from source:

```sh
dexcli visualize meter_flow.py --json --out .dex/meter-readings
```

## Delivery and retries

- One controller receives each meter's traffic. For multiple controller
  instances, route each meter to one instance. Arrival order is the order
  that the controller receives complete readings. Sequence numbers identify
  readings, and an individual sequence always represents the same payload.
- The gateway retries an unconfirmed reading before sending later readings
  for that meter if it needs to preserve arrival order across a controller
  restart or prolonged admission outage.
- Stable Dex request IDs deduplicate admission retries in the latest run's
  retained request window. A replay after a newer run starts, the receipt
  is evicted, or the run is purged can be processed again. The consumption
  service's stable reference still protects the household record.
- A service outage leaves the reading in its current durable Step. After
  five attempt failures, a Dex Timer delays the next round of retries. A
  leak-check retry resumes at the leak check, after the recorded consumption
  checkpoint.
