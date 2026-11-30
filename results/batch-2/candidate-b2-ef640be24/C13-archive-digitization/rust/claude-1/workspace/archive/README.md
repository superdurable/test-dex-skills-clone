# Archive digitization (Dex, Rust)

One `DigitizationFlow` per collection (`digitization-<collection>`), with two parallel
lanes in one lifecycle: text recognition (OCR) and color correction. Each lane runs one
box per Step execution and loops to the next, with a durable 1-minute Timer between boxes.

- **Neither lane waits for the other.** Both start from the same Step.
- **Stop** (`StopDigitization` RPC, one kind or both) sets a per-kind flag and wakes the
  pause. The box in progress finishes and commits; the next box never starts. The lane
  ends as `Stopped` ("stopped early").
- **Restart safety:** boxes done is committed with each step decision, and the next box
  index travels in the Step input, so a finished box is never repeated. The service call
  carries an idempotency key (`flow-kind-box`) for the crash window inside one box.
- **Ends** when both lanes completed, stopped, or failed (`graceful_complete`).
  A lane whose service keeps failing (5 attempts) is marked `Failed` without killing the other.
- **State**: Attributes `ocr-progress`/`color-progress` (boxes done, count, status) and
  `*-stop-requested`, read by the controller without Flow code.
- External services are fixed-result stubs in `src/services.rs`. Calls get a 30 min timeout.

## Run locally
```
dexcli dev -open=false            # keep stdin open; Dex Server on 127.0.0.1:8801
cargo run -- worker               # in one terminal
cargo run -- start c1 3           # starting twice is safe
cargo run -- stop c1 [ocr|color]  # both when kind omitted
cargo run -- status c1
dexcli visualize -open=false -json -lint app src/flow.rs
```
Not covered: authentication, custom UI, real services (Dex Web provides Runs/history).
