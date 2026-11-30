# Travel assistant on Dex (Go)

One durable Dex Flow per employee (`travel-<employeeId>`, never closes). SDK `sdk-go v1.45.16`.

```
travel/flow.go        Flow, Steps, RPCs (the process)
travel/types.go       state types, chunk/page keys, approval digest, booking reference
travel/services.go    Services interface + FixedServices (all external calls return fixed results)
controller/           Worker+Client wiring and every user action / read
cmd/controller/       HTTP wrapper  (X-Employee-ID header = trusted employee identity)
controller/controller_test.go   integration tests against a real Dex Server
```

Run: `dexcli dev -open=false`, then `go run ./cmd/controller` (env `DEX_ADDRESS`, `LISTEN_ADDRESS`).
Test: `DEX_ADDRESS=localhost:8801 go test ./controller -count=1`.

| Action | HTTP |
| --- | --- |
| start (idempotent, also implicit on first send) | `POST /conversation/start` |
| send message | `POST /conversation/messages {"id","text"}` |
| Stop | `POST /conversation/stop` |
| approve / reject | `POST /conversation/approvals {"approvalId","digest","approve"}` |
| switch model | `PUT /conversation/model {"model":"fast\|careful"}` |
| state after reload (history page, pending approval, queued, live text) | `GET /conversation` |
| older history | `GET /conversation/history?token=` (token = `olderToken`) |
| live answer (SSE) | `GET /conversation/stream?resume=<liveAnswer.resumeToken>` |

## How the requirements are met
- **Order:** messages go to the `user-messages` Channel; `awaitUserMessage` takes one per turn (FIFO). Queued ones are listed by `GetQueuedMessages`.
- **Approval exactly once:** `book_flight`/`cancel_booking` run only in `applyApprovalDecision`. The approval stores the exact call and a digest; the decision must carry that digest, only one decision is accepted, and it is rejected after Stop. The booking reference is `BookingReference(flowID, approvalID)`, identical on every retry, so a timeout after booking retries safely (tested: 2 calls, 1 booking). After 4 attempts without confirmation the result is recorded as `unknown` with the reference, never re-run.
- **Stop:** `StopAnswer` (under the turn locks) cancels `generateAnswer`/`awaitApproval` and starts `closeStoppedTurn`. Every Step that continues a turn checks it is still live. The booking Step holds the same locks across its call, so Stop waits for it (controller retries lock conflicts) and its result is kept. A booking not yet started when Stop wins does not run.
- **History:** `history` AttributeMap, 100 messages per chunk, key = zero-padded first seq, nothing deleted. Each Step loads only the chunks it needs (chosen per movement). The model gets `context-summary` + the last 40 messages; `compactHistory` summarizes when >60 are unsummarized.
- **Screen:** answer text goes to the `answer-stream`; saved history/approval are Attributes. `State` rebuilds the partial answer from the Stream and returns the resume token.
- **Model switch:** stored in `model-choice`, copied into the turn when it starts.

## Assumptions and limits
- Employee identity comes from a trusted gateway header; the controller does no authentication.
- A stopped answer is saved as a "(answer stopped by the employee)" marker; the partial text is only in the Stream, not in history.
- Approvals have no deadline. Approving a stale/mismatched request is rejected, not queued.
- A message sent while an answer runs is not in history until its turn starts (it appears in `queued`).
- Stop during a running booking returns after the booking finishes (bounded by the controller's context). Not covered by an automated test (the fake books instantly).
- FakeServices keep results in memory; the real booking service must honor the caller reference.
- `dexcli visualize travel/flow.go` has no errors; one warning remains: it cannot trace `closeStoppedTurn` from the Stop RPC (it is started there).
- Tests need a running Dex Server; the long-history test (130 turns) takes about a minute.
