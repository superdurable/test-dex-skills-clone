# Photo print orders

This is a Python Dex process and command-line controller. It uses the released `dex-python-sdk` 1.45.4 (Python 3.11+) and a fixed, asynchronous render-service function. No external render service or UI is used.

## Run

Start a Dex Server, for example in a terminal with `dexcli dev --open=false`. Use the Dex Server address it prints (the examples assume `127.0.0.1:8801`). In this directory:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python controller.py --server 127.0.0.1:8801 worker
```

Leave the worker running. In another terminal, start and read an order:

```sh
.venv/bin/python controller.py --server 127.0.0.1:8801 start order-123 example-order.json
.venv/bin/python controller.py --server 127.0.0.1:8801 read order-123
```

The JSON contains a `photos` array of 1–200 objects, each with nonempty `photo_id`, `print_size`, and `paper_type` strings. Each array entry is an independent print, even if photo IDs repeat. `start` and `read` are the complete set of user actions. Use a unique order ID; repeating the same ID and payload is idempotent, while a different payload conflicts. Reads return `rendering`, `ready`, or `failed`; a packing summary exists only for `ready`. An exhausted render retry budget produces `failed` after the remaining branches finish, never a false ready state.

The worker needs sufficient task capacity for the desired concurrency across all orders. It requests 202 slots (including one reserved RPC slot), enough for 200 simultaneous render calls for one order when available; additional concurrent orders require additional capacity/workers and server limits configured accordingly. A real render integration must be asynchronous, use the supplied stable order-and-position idempotency key, and support calls lasting up to the configured ten-minute attempt timeout. Dex may replay a render after an uncertain outcome, so the downstream service must deduplicate that key.

## Model and verification

One `PhotoOrder` Flow owns an order. Start initializes `order-status` to `rendering` atomically, then `StartRendering` fans out one `RenderPhoto` Step per array position and one `PackOrder` join. Each render has a separate retry budget of one hour; exhausted attempts route to `RenderFailed`, which reports a failed branch without interrupting other photos. Dex's `Join` durably records one result per branch. `PackOrder` waits for all branches, orders results by original position, and commits the summary and `ready` status together, or commits `failed` if any render failed. There are no RPCs, timers, streams, SubFlows, or external state stores. The nearest SDK pattern is await-parallel-steps; this adds independently retried work and an explicit failure result. The Flow uses the server's default durability and no overall Flow timeout. The render Step has a ten-minute per-attempt timeout and no heartbeat timeout; the stub is immediate. The one-hour retry duration is a Dex retry budget, not a deadline for queued work before a worker takes it.

Run the real-server integration test against an otherwise idle server:

```sh
.venv/bin/python test_integration.py 127.0.0.1:8801
```

It holds 200 render calls concurrently, injects one transient failure, verifies that only that photo retries, checks duplicate start, and reads the completed 200-entry summary. It uses an injected test render function and a unique order ID.
