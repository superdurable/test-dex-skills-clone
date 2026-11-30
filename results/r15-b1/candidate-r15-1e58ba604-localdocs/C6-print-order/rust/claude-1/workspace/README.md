# Photo print shop (Dex, Rust)
- `src/order.rs`: `OrderFlow` (Flow ID = order number). One `RenderPhoto` Step per photo (Join fork), all parallel, each retried up to 1h on its own; `AwaitPhotos` joins and completes with the packing summary.
- `src/main.rs`: Worker + HTTP controller. `POST /orders`, `GET /orders/{order_number}` -> `{status: rendering|ready|failed, packing_summary}`.
- Env: `DEX_TEST_SERVICES_URL` (required), `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801), `CONTROLLER_PORT` (8080), `CACHE_DIR`.
- Run: start `dexcli dev`, then `cargo run`.
