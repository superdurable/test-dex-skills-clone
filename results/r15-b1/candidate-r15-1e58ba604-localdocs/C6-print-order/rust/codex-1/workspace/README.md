# Photo print orders

One Dex `PhotoPrintOrder` Flow owns an order. Its Flow ID is the order number.
The input is an order number and 1–200 photo lines with a photo ID, print size,
and paper type. Each line has its own position even when photo IDs repeat.

`DispatchPhotos` starts one `RenderPhoto` Step per line and one
`FinishOrder` Step waiting on their Dex Join. Each render has its own retry
budget and reports one outcome with its Step commit. If retries run out, a
recovery Step reports the failed line to the same Join so the other renders can
continue. `FinishOrder` waits for all outcomes, orders them by input position,
and commits the packing summary and completion together. An order with any
failed lines finishes in a failed state and has no packing summary.

The controller runs the Worker, submits an order, and reads status. Rendering
uses the provided HTTP service directly from the render Step. Dex owns all
workflow state.

## Run locally

Build with Cargo and the released `dex-sdk` 1.45.8. Use a running Dex server
that supports protocol 7 and allows at least 201 pull slots per Worker. One
Worker has 200 render slots worth of capacity plus a slot for coordination.
Orders submitted concurrently share that capacity. Add Workers for
additional simultaneous orders.

Set `DEX_SERVER_ADDRESS` to your Dex server's host and port (default
`127.0.0.1:8801`). Set `DEX_TEST_SERVICES_URL` to the base URL supplied for
the render service. The Worker reads both settings at startup and opens
outbound connections. Run it in its own terminal.

```sh
cargo build --locked
./target/debug/photo-print-shop worker
```

Submit an order from a JSON file or use `submit -` to read JSON from stdin.

```sh
./target/debug/photo-print-shop submit - <<'JSON'
{
  "order_number": "ORD-9",
  "photos": [
    {"photo_id": "P-17", "print_size": "10x15", "paper_type": "glossy"},
    {"photo_id": "P-18", "print_size": "20x30", "paper_type": "matte"}
  ]
}
JSON
./target/debug/photo-print-shop status ORD-9
```

Submission returns the order number and Dex run ID. Status returns
`rendering` until the order settles, `ready` with
`packing_summary.photo_count` and `packing_summary.photos` on success,
or `failed` with any recorded line failures. Status reads work after the
Worker stops and while the Dex run is retained.

## Process decisions

- Each order number identifies one submission while its Dex run is retained.
  A duplicate submission returns an error. Use `status` to check an order
  if its submission result is uncertain.
- Every input line represents one requested print. Repeated photo IDs are
  allowed. Packing entries follow input order, with one service result per
  line.
- Dex applies a one-hour retry budget to each render starting at its first
  delivery. Dex may let the last scheduled attempt finish beyond the budget.
  The HTTP request has a 305-second timeout to accommodate a five-minute
  service response. The Dex Execute and heartbeat timeouts are both 315
  seconds.
- Exhausted renders leave the order failed after the remaining renders
  settle. Staff actions are submission and status lookup. Retries run
  automatically.
- With the supplied service contract, retrying an ambiguous request can
  repeat that photo's render. The workflow uses the same order number,
  photo ID, size, and paper on each attempt. The Dex Join commits one
  outcome per line and other lines keep their own progress.

Run `make check` for formatting, lint, release compilation, and Dex Flow
graph validation. It requires `cargo`, `dexcli`, and `jq`.
