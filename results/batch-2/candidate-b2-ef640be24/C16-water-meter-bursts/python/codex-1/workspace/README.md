# Water meter reading drain

A `MeterReadings` run owns one meter's current burst. The first reading is its start input. Later readings enter its durable FIFO channel through `submit_reading`. One chain of Steps calls consumption, then leak checking, and increments the durable `done` Attribute. The final Step atomically closes only if the channel is empty; otherwise it takes the next reading. The controller retries a rejected admission if closure wins. A new burst reuses the meter's Flow ID in a new run. No timer or waiting run is left for a quiet meter.

The two services in `meter_flow.py` are fixed-result functions. The `done` value counts completed deliveries in the latest run, not a lifetime total; it resets for a new run. The retained result can be read after completion until that run is replaced or removed. A retry may cause the same reading to be processed more than once across runs. Consumption must use the specified `(meter_id, sequence)` reference, and a real leak service must tolerate repeat checks or provide its own idempotency keyed by the same reference. This example does not detect a conflicting volume sent with the same reference.

The gateway must submit each meter's readings in arrival order, waiting for acceptance or retrying an unknown outcome before submitting the next one. FIFO reflects Dex's accepted publication order; independently concurrent calls cannot establish an external arrival order. Calls for different meters may run concurrently. The gateway must retry any failed or unknown submission with the same meter ID and sequence. Bounded retries in the controller do not mean acceptance when they exhaust. A production ingress needs durable upstream retry/backpressure and authentication.

Real service calls require bounded timeouts and appropriate retry/recovery. In particular, do not replace the fixed stubs with non-idempotent effects: a Step can run again after an uncertain outcome. This demonstration uses `ALLOW_IF_NOT_RUNNING`; an operator must recover a failed run and its queued readings before admitting a replacement if real services can exhaust retries. Failure recovery and retained-run policy require a production design.

## Run locally

Requires Python 3.10+, `dexcli`, and the released SDK. Tested here with Python 3.14, SDK 1.45.17, dexcli 1.48.0 and local server 0.1.37.

```sh
python3 -m venv .venv
.venv/bin/pip install .
dexcli dev -open=false -connectors-mcp=false
# In another terminal:
.venv/bin/python controller.py
```

The demonstration submits 50 readings, waits for completion, and reads the count. `Controller.submit(Reading(...))` and `Controller.done(meter_id)` are the minimal integration interface. Set `DEX_SERVER` to change the address.

Validate the source and graph with:

```sh
.venv/bin/python -m compileall -q meter_flow.py controller.py
dexcli visualize meter_flow.py --json --out - --python .venv/bin/python
```
