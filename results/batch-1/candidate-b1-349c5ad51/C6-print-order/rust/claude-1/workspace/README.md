# Photo print orders (Dex, Rust)

- `src/print_order.rs`: `PrintOrderFlow`. Validates the order, renders every photo in parallel (one `RenderPhoto` Step each, retried alone for up to 1 hour), joins on all results with a Dex `Join`, then `PackOrder` stores the packing summary and completes the order with it.
- `src/render_service.rs`: stub render service (fixed result).
- `src/controller.rs`: `submit_order` (start, idempotent per order ID) and `get_order` (status plus packing summary once ready).
- `src/main.rs`: runs a Worker and the controller against a local server: `dexcli dev` in one terminal, `cargo run [order-id]` in another (`DEX_SERVER` overrides 127.0.0.1:8801).

A photo whose retries run out reports a `Failed` result, so the join still fires. The order is then `RenderFailed`, never `Ready`.
