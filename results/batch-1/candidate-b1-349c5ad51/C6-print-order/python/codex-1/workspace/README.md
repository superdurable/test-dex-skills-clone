# Photo print orders

A Python Dex Flow owns one order. `StartOrder` marks it rendering and fans out one `RenderPhoto` Step per order line. Each branch has its own retry policy and returns one result to a Dex Join. `PackOrder` waits for all branches, writes the summary and ready status together, and completes with the summary. Line numbers distinguish repeated photo IDs and preserve input order. State and the summary remain readable after completion. There are no staff mutations other than starting an order; the controller implements start, read, and an optional wait.

The render function is a fixed, immediate stand-in. A real rendering service must accept and honor the provided order-and-line idempotency key, including across timeouts and overlapping retries, and support lookup or reconciliation after an uncertain outcome. Each render attempt has a 14-minute service timeout, a 15-minute Step and heartbeat timeout, and a one-hour retry duration with backoff. Dex's retry duration controls when another retry is scheduled; a running or queued attempt may finish after the hour. When retries are exhausted, that branch stops without satisfying the join. Other branches continue and the order remains rendering; the failed Step is visible in Dex history. Operator recovery is not implemented.

The Flow uses Dex state and a bounded Join (at most 200 branches), no external store, no SubFlows, no connectors, and no UI. The controller is a local example, without authentication. Run it only at a trusted boundary. Flow and Step names and serialized dataclass fields are durable contracts for open runs.

## Run locally

Requires Python 3.11+ and a compatible `dexcli`/Dex Server. Install the pinned released SDK:

```sh
python3 -m venv .venv
.venv/bin/pip install -e .
PATH="$PWD/.venv/bin:$PATH" dexcli visualize photo_order.py --schema-version 2.0 --json --out definitions/photo-order
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

Use the server address printed by `dexcli dev` if it differs from `127.0.0.1:8801`. In another terminal:

```sh
.venv/bin/python controller.py worker
```

In a third terminal:

```sh
.venv/bin/python controller.py start order-123 example-order.json
.venv/bin/python controller.py read order-123
.venv/bin/python controller.py wait order-123
.venv/bin/python controller.py read order-123
```

Pass `--server HOST:PORT` before the command when needed. The order file is an array of 1–200 objects, each with nonempty `photo_id`, `print_size`, and `paper_type` strings. The order ID must be stable and unique. Starting the same ID with the same complete request returns the existing run; a different request conflicts. The optional wait is bounded; a timeout does not mean the order failed. Immediately after start, a read may precede the first Step; the controller displays rendering until the Flow writes its status.

The Flow definition is generated source output. Re-run the visualization command after changing the Flow and check `valid` in the resulting JSON. The Worker publishes this definition on startup.
