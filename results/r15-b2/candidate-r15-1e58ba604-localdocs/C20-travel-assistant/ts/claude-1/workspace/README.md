# Travel assistant on Dex (TypeScript, `@superdurable/dex` 1.45.16)

- `src/flow.ts` – `TravelAssistantFlow`: one Flow per employee (`travel-assistant-<employee>`), no timeout, lives for years.
- `src/types.ts` – state: `history` (AttributeMap, one instance per message, zero-padded sequence key), `window` + `summary` (what the model sees), `convo` (turn state), `modelChoice`, Channels `inbox`/`approvals`, Stream `answer`.
- `src/services.ts` – calls to the provided LLM, flight, policy and booking services (`DEX_TEST_SERVICES_URL`).
- `src/controller.ts`, `src/main.ts` – minimal controller (class + HTTP, routes listed in `main.ts`).
- `test/e2e.ts` – end-to-end run against a started controller.

Run: `DEX_FLOW_SERVICE_ADDRESS=<dex host:port> PORT=3000 npm start`; test: `CONTROLLER=http://localhost:3000 npm test`.

## How the requirements are met
- **Order of messages**: `sendMessage` publishes to the `inbox` Channel; only `AwaitMessage` consumes one message per answer, so FIFO and after the current answer. Waiting messages are read with `getSnapshot` (loads the Channel).
- **Approval**: `book_flight`/`cancel_booking` store a `pendingCall` (exact args, request id `<flowId>:req-<seq>`) and wait on `approvals`. `decideApproval` accepts only the pending request id; the Step takes the args from the saved call, never from the approval. Admission (`phase: admitted`) commits once, then `RunBookingTool` runs. The request id is the booking-service `reference` (and `request_id`), so retries after the 504 are one booking.
- **Stop**: `stopAnswer` (locks `convo`) records the stop, cancels `CallModel`/`AwaitApproval`/`RunReadTool` and starts `ResolveStopped`. `RunBookingTool` is never cancelled; if a call is admitted, its commit step records the result and then resolves the stop.
- **History/model context**: full history is paged via `historyPage`; the model gets `summary` + `window`. `Compact` folds older messages into a summary (one commit with the window trim) when the window exceeds 40 messages, keeping 10.
- **Screen**: Stream `answer` (turn id + attempt tagged deltas) for live text; `snapshot` + `historyPage` after reload.
- **Model switch**: `setModel` writes `modelChoice`; copied into the turn when an answer starts.

## Assumptions
- Stop after an approval was committed (admitted) but before the booking call starts still lets the booking run ("started" = approved and admitted).
- A tool failure after retries is reported to the model as "outcome unknown" for writes; it is never retried automatically.
- Stop cancels a partial answer; the partial text is not saved, only a "stopped" note in history.
- Dex limits one run's active state to 64 MiB; at tens of thousands of short messages this fits. Beyond that, old history would need archiving outside Dex.
- Not exercised in tests: Stop during a running model call, Worker crash.
