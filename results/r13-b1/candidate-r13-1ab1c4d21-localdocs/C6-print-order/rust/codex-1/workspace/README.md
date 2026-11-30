# Photo print shop

One `PrintOrder` Flow owns one order. The controller submits an order number
and 1–200 photo entries. A repeated submission of the same order returns the
existing run. The order number identifies a single order.

`DispatchPhotos` starts one `RenderPhoto` Step per entry and a
`PackOrder` Join. Each render Step calls the supplied service with its own
print specification and has its own bounded retry policy. An exhausted branch
reports failure to the Join so the other branches can finish independently.

`PackOrder` waits for every branch. With all renders successful, it records
the packing summary and completes the Flow with that same summary. A permanent
render failure leaves the order failed and produces no packing summary. Staff
read the committed order state through the controller. The summary follows
submission order, with one result per entry even when photo IDs are repeated.

## Run locally

Build with Rust 1.97 or newer and the locked crates.io dependencies.

```sh
cargo build --release --locked
```

Use a Dex Server reachable at `DEX_SERVER_ADDRESS` (default
`127.0.0.1:8801`). For a private development instance, choose two free ports
and a fresh state directory. For example, with ports 18801 and 18802 free,
run this in a dedicated terminal.

```sh
mkdir -p .local
dexcli dev --open=false --connectors-mcp=false \
  --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex-state"
```

Start the Worker in a second terminal. It reads the supplied
`DEX_TEST_SERVICES_URL` at startup. Set `DEX_SERVER_ADDRESS` to the address
printed by your server.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
./target/release/photo-print-shop worker
```

Use the same Dex address in the controller terminal. The `start` command
accepts a JSON file or `-` for stdin. It prints the order number, Flow ID, and
run ID. `status` accepts the original order number and prints JSON.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
./target/release/photo-print-shop start - <<'JSON'
{
  "order_number": "ORD-9",
  "photos": [
    {"photo_id": "P-17", "print_size": "10x15", "paper_type": "glossy"},
    {"photo_id": "P-18", "print_size": "20x30", "paper_type": "matte"}
  ]
}
JSON
./target/release/photo-print-shop status ORD-9
```

The status is `rendering`, `ready` with a `packing_summary`, or `failed`
with an error. Submitting different photo entries under an existing order
number returns a conflict. Use Ctrl+C in the Worker or private server's
terminal to stop that process.

## Operating assumptions

- The Worker provides enough slots for a 200-photo order when capacity is
  available. Provision additional Workers for overlapping full-size orders,
  and allow at least 202 concurrent tasks per Worker on the Dex Server.
- The one-hour window starts with each photo's first render attempt. The HTTP
  timeout allows five minutes plus five seconds of transport overhead, capped
  at the time left in that branch's retry window.
- Repeated renders of the same print specification are assumed to be safe.
  The service contract gives a deterministic file path in its response example
  and defines no deduplication API. If the Worker loses a successful response
  or its Dex commit, the same photo can be rendered again. Each branch's
  result is committed once and the packing summary contains one entry per
  submitted photo.

## Source checks

```sh
cargo fmt --all -- --check
cargo clippy --locked -- -D warnings
mkdir -p .local/graphs
dexcli visualize src/print_order.rs --json --lint app --out .local/graphs/print-order
cargo build --release --locked
```
