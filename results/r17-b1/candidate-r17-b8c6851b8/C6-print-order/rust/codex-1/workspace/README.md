# Photo print orders

One Dex `PrintOrder` Flow handles each shop order. The first Step forks one
`RenderPhoto` Step per order line. Each Step calls the render service and
has its own durable retry policy. A successful render reports its result in
the same commit that ends its branch. If retries run out, a recovery Step
reports the failed line so the other renders can finish independently.

`PackOrder` waits for every branch to report. It checks that every line
reported exactly once and returns the packing summary as the completed Flow's
output. The controller reads the run status and, once complete, that output.
If any line exhausts its retries, the order fails after all lines have
settled and the controller reports the failure.

Order numbers identify a single order. Duplicate submissions are rejected.
Repeated photo IDs are allowed, and each list position represents one print.
Packing summaries follow input order. Submission is the only write action
for staff. Dex handles render retries automatically.

## Run

Build with Rust 1.97 or later and the released dependencies in `Cargo.lock`.

```sh
cargo build --locked
```

Point `DEX_SERVER_ADDRESS` at your running Dex Server. It defaults to
`127.0.0.1:8801`. Export the provided `DEX_TEST_SERVICES_URL` in the worker's
environment. Start the worker in its own terminal.

```sh
./target/debug/photo-print-shop worker
```

Save an order as `order.json`.

```json
{
  "order_number": "ORD-9",
  "photos": [
    { "photo_id": "P-17", "print_size": "10x15", "paper_type": "glossy" },
    { "photo_id": "P-18", "print_size": "20x30", "paper_type": "matte" }
  ]
}
```

Submit it and read its current state from another terminal with the same Dex
address.

```sh
./target/debug/photo-print-shop start order.json
./target/debug/photo-print-shop status ORD-9
```

`status` returns JSON with `rendering`, `ready`, or a terminal failure
status. A ready order includes `packing_summary` with `photo_count` and the
ordered `photos` array of render results. Status remains readable while
Dex retains the run, including when the worker is offline. If submission's
response is lost, look up the order by its number.

## Runtime behavior

- The worker opens 201 Step slots by default, enough for a 200-photo order
  plus the coordinator. Size the worker pool for overlapping orders.
  `PRINT_SHOP_WORKER_SLOTS` overrides the number of slots per worker.
- HTTP calls have a 310-second limit for the documented five-minute render.
  Dex's Execute and heartbeat timeouts are 320 seconds. The one-hour
  per-photo retry window starts at first dispatch and governs retry
  scheduling. Dex lets a scheduled attempt run to its own timeout.
- The render API provides no idempotency-key field. The app assumes that
  repeating the same render request is safe. A lost response or interrupted
  Dex commit can repeat the affected call. Summary entries are committed
  once per line.
- Disposable SDK caches are created under `.local/cache`. Set
  `PRINT_SHOP_CACHE_DIR` to change the parent directory.

Verified with dexcli 1.48.1 and Dex Server 0.1.37.
