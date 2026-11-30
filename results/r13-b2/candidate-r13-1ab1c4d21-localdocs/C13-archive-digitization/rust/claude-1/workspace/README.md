# Digitization on Dex (Rust)

One `DigitizationFlow` per collection (Flow ID `digitization-<collection>`). It runs two independent
chains in parallel: OCR (`RecognizeBox`) and color correction (`CorrectBox`), one box per Step execution.

- Pause: a durable 1-minute Timer in WaitFor before every box after the first.
- Idempotency: reference `<collection>-<ocr|cc>-<box>`, so any repeat is ignored by the service.
- Progress (`<kind>-boxes-done`) commits with the box result, so a restart never redoes a finished box.
- Stop: `StopDigitization` RPC (ocr, color, or both) records a stop attribute and wakes the pause. A running box
  finishes; the next box is not started. A permanent 4xx refusal (e.g. quota) or exhausted retries stops that kind early.
- Status: `GetDigitizationStatus` RPC returns per kind boxes done, status (running/completed/stopped), stopped_early, reason.

Run (set `DEX_SERVER_ADDRESS`, default 127.0.0.1:8801, and `DEX_TEST_SERVICES_URL`):

    cargo build
    target/debug/digitization worker            # keep running
    target/debug/digitization start <collection> <boxes>
    target/debug/digitization stop <collection> [ocr|color|both]
    target/debug/digitization status <collection>
    target/debug/digitization wait <collection>

Assumptions: the "customer" is this archive, and the 1-minute pause is applied per collection chain; two collections
digitized at once could hit the service's pause rule, so 409/429/5xx replies are retried with backoff. Other 4xx replies are
treated as permanent refusals. Box calls get a 45 min timeout (real max is 20).
