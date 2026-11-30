# Photo print orders on Dex (Rust, dex-sdk 1.45.7)

One order = one `PrintOrderFlow` (Flow ID = order ID).

- `ReceiveOrder` validates (1–200 photos, unique IDs), sets status `rendering`, and forks one `RenderPhoto`
  Step per photo plus one `PackOrder` join Step (SDK `Join`).
- `RenderPhoto` retries only itself (backoff, `total_duration` 1 h; `RENDER_RETRY_SECONDS` shortens it
  for drills). On exhaustion `RecordRenderFailure` reports a `Failed` result so other photos are not held up.
- `PackOrder` waits for all branches, then writes the packing summary (count + each result once, in
  photo order) and sets `ready`. If any photo failed, the status is `render-failed`, no summary, Flow fails.
- Staff read `order-status` and `packing-summary` Attributes (`Controller::read_order`).
- `src/render_service.rs` is the fixed-result stub (`fail-*` photo IDs always fail).

Run: `dexcli dev`, then `cargo run --bin controller` (add `WITH_FAILING_PHOTO=1 RENDER_RETRY_SECONDS=20`
for the failure path). Management of runs is in Dex Web (Rust has no FDG metadata).
