# Travel assistant (Dex, TypeScript)

- `src/flow.ts` – `TravelAssistantFlow`: one long-lived Flow per employee (`travel-<employee>`).
- `src/services.ts` – model/flight/policy/booking HTTP calls (`DEX_TEST_SERVICES_URL`).
- `src/controller.ts` – starts Worker+Client; one method per user action and state read.
- `src/main.ts` – tiny HTTP wrapper: `POST /conversation|message|stop|approve|decline|model`, `GET /state|history|answer` (all take `employee`).

Run: `DEX_FLOW_SERVICE_ADDRESS=<dex addr> PORT=8080 npm start`.

Design
- Queue: `sendMessage` publishes to an `inbox` Channel; one `AwaitMessage` Step consumes FIFO after the current answer. `getState` lists waiting messages.
- History: `history` AttributeMap, chunks of 50 (`current` + immutable `c<N>`); read newest page first via `getHistoryPage(cursor)` (Client attribute read, no enumeration). The model gets `summary` + `recent` (compacted at 40 messages via the model's `summarize`, keeping 12).
- Approval: booking/cancel tool call is committed, request id = seq of that message, stored as `pending`; `decide` (transactional, locked) accepts only the matching, undecided request. Booking reference = `<flowId>:<requestId>`, so every retry (incl. 504 after apply) is the same booking.
- Stop: transactional RPC cancels model/summary/read-tool/approval Steps, never `RunWriteTool`; a started booking commits its result, then the turn is resolved.
- Model switch: stored preference, copied into the turn when the next message is taken.
- Live text: `answer` Stream `{turnId, attempt, delta}`; reload uses committed history, `getState` (pending approval + queued).

Assumptions: one tool call per model reply; Stop records a marker message instead of partial streamed text; messages after Stop wait until an in-flight booking finishes; stored history is bounded by Dex's 64 MiB run-state limit (~100k+ short messages) — beyond that archive externally; approval of a request id is idempotent (repeat returns the first reply).
