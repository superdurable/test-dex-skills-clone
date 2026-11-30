# Print order rendering (Dex, Rust)

- `PrintOrderFlow` (src/orders/flow.rs): one Flow per order (Flow ID `order-<number>`).
  `StartRendering` forks one `RenderPhoto` Step per photo plus a `CompleteOrder` join Step (Dex `Join`).
  Each photo has its own retries (2s backoff doubling to 60s, up to 1 hour total; 5-6 min call/method timeout),
  so a retry never re-renders other photos. Exhausted photos report a failed result via `RecordRenderFailure`.
  `CompleteOrder` waits for all results, writes the packing summary, and completes the Flow with it as output.
- Controller (src/main.rs, also hosts the Worker):
  - `POST /orders` `{"order_number","photos":[{"photo_id","print_size","paper_type"}]}` (1-200 photos)
  - `GET /orders/{number}` -> `state` (`rendering`|`ready`|`failed`) and `packing_summary` once finished.
- Env: `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801), `CONTROLLER_ADDR` (default 127.0.0.1:8080),
  `BLOB_CACHE_DIR`, `DEX_TEST_SERVICES_URL` (render service).
- Run: `dexcli dev`, then `cargo run`.

Assumptions: a photo whose render fails for an hour makes the order `failed` (never `ready`); its summary
(with every result) is still readable. 4xx render answers are treated as permanent. Resubmitting the same
order number is idempotent while the order exists. Flow timeout 4h.
