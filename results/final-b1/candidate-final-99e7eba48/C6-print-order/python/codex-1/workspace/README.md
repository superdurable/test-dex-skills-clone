# Photo print orders

One `PhotoOrderFlow` owns an order. `AcceptOrder` validates 1–200 photo lines, records `rendering`, and atomically forks one `RenderPhoto` execution per line plus a `PackOrder` join. Each render has its own retry history and an hour-long retry scheduling budget. The join waits for every successful result, sorts by original line, stores the packing summary and `ready` status, and completes with the same summary. A line number is the identity of an item in the order, so duplicate photo IDs are allowed and appear once per line. The Join stores each branch result durably; it is the only writer of the final list. No external database or UI is needed.

The rendering function is a fixed-result stand-in. An actual render service must honor the supplied `order_id:line` idempotency key and reconcile an uncertain response before repeating an effect. A render attempt may run for up to ten minutes; Dex's one-hour retry duration controls whether a new retry is scheduled, and does not interrupt an attempt already running. If the retry budget is exhausted, Dex fails the order; the controller reports `failed`, and never reports a partial order as ready. There is no manual recovery action in this example. A real provider must use a bounded client call and support idempotent recovery. The worker capacity is 256, allowing 200 photo steps for an otherwise idle worker; other concurrent orders can compete for capacity.

The only user actions are start and read. Starts use the order ID as the stable Flow ID and a hash of the complete input as the request ID; repeating the same start is idempotent, while a different request using the same ID is rejected. The controller reads durable Attributes and the Flow status, including after completion. It is a local trusted operator tool; no authentication or authorization layer is included. Dex Web can inspect runs and history. Local execution is assumed; no Dex Cloud deployment is configured. The fixed service requires no connector or credentials.

## Run

Requires Python 3.11+ and a compatible `dexcli` and Dex Server. Install the released SDK and render the definition:

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize order_flow.py --schema-version 2.0 --json --out definitions/photo-order
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir "$PWD/definitions" --zd-data-dir "$PWD/.dex-data"
```

Use the server address printed by `dexcli dev` (the default is `127.0.0.1:8801`); keep the server and worker running in separate terminals:

```sh
.venv/bin/python controller.py --server 127.0.0.1:8801 worker
.venv/bin/python controller.py --server 127.0.0.1:8801 start example-order.json
.venv/bin/python controller.py --server 127.0.0.1:8801 read example-order-1
```

Do not reuse an order ID for a different order. The fixed renderer returns immediately; it does not simulate real render latency or failures. Change the example order ID for another run.
