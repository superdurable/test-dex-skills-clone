# Photo print orders

A Dex Flow owns one order. Its start Step forks one render Step per photo and one
packing Step that waits for every branch. A render Step calls the provider for
one order line and has its own durable retry policy. Success and exhausted
retries both report to the join, so one failed photo leaves other branches
running. If all branches succeed, the packing Step stores the ready state and
completes the Flow with the same packing summary.

The controller submits orders and reads the committed order state directly
from Dex. The state starts as `rendering`, becomes `ready` with the summary, or
becomes `failed` with the failed photo IDs after the branches finish.

## Run locally

Use Python 3.11 or newer and a reachable Dex Server compatible with
`dex-python-sdk==1.45.17`.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_SERVER_ADDRESS` to the server's gRPC address (default
`127.0.0.1:8801`). Set `DEX_TEST_SERVICES_URL` to the provided render service
base URL from [SERVICES.md](SERVICES.md). Start the Worker in its own terminal
and wait for its ready message, which includes its PID.

```sh
.venv/bin/python controller.py worker
```

Save the order as `order.json` with an order number and 1–200 photo entries.

```json
{
  "order_number": "ORD-9",
  "photos": [
    {"photo_id": "P-17", "print_size": "10x15", "paper_type": "glossy"}
  ]
}
```

From another terminal configured with the same Dex address, submit the order
and query it by order number. Both commands return JSON.

```sh
.venv/bin/python controller.py submit order.json
.venv/bin/python controller.py status ORD-9
```

A ready response includes `packing_summary.photo_count` and
`packing_summary.render_results`. Each result contains a `photo_id` and
`rendered_file`. Dex also returns that summary as the Flow's completion
output. A failed order includes `failed_photo_ids`.

## Order and retry behavior

- An order number identifies one immutable order. While Dex retains the run,
  submitting the same payload again returns its run ID and submitting changed
  photos under that number is rejected.
- Each list entry is one print, so a photo ID can occur on multiple lines.
  Summary entries follow the input order.
- The one-hour window starts when Dex accepts the order. Each photo has
  independent retry backoff and each request has its own timeout. The Worker
  has 200 render slots plus a slot for coordination. Size the Worker pool for
  the number of orders expected to render simultaneously.
- The Worker sends a stable idempotency key for each order line. The service
  contract specifies that a 503 leaves the render unapplied. The application
  assumes that repeating an identical request targets the same render path.
  After a lost response or a Worker interruption, Dex can call the provider
  again for the same photo. Provider-side deduplication of those calls depends
  on the provider honoring the key.

Run the source checks with the installed Dex CLI and Python environment.

```sh
.venv/bin/python -m py_compile print_order.py controller.py
dexcli visualize print_order.py --json --out -
```
