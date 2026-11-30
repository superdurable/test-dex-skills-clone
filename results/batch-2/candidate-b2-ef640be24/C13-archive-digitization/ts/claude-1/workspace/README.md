# Archive digitization (Dex, TypeScript)

One `DigitizationFlow` per collection (Flow ID `digitization-<collectionId>`).
The OCR loop and the color-correction loop run in parallel branches of that Flow
and never wait for each other. Each loop: `ProcessBox` -> `PauseBetweenBoxes`
(1-minute Timer raced with a stop signal) -> `ProcessBox` ... A Join closes the
Flow when both loops have completed, stopped, or failed.

- Stop: `stopDigitization` RPC publishes one stop message per kind. A kind
  finishes the box it is running and starts no other.
- Restart safety: each finished box is committed (`boxesDone`) with the step
  result, and the start uses a fixed Flow ID, so nothing finished is repeated.
  The (fake) service gets a stable idempotency key per box for the one box that
  may be in flight at a crash.
- State per kind (`DigitizationController.getState`): `boxesDone`, `status`
  (`running|completed|stopped|failed`), `stoppedEarly`.

Commands: `npm run build`; `dexcli visualize -json -open=false -out - src/digitization-flow.ts`;
with `dexcli dev` running, `DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 node dist/src/verify.js`
(real-server checks) or `npm run demo`.
Use TypeScript 5.x: the FDG analyzer fails on TypeScript 7.
