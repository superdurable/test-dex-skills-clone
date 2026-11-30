# Travel assistant (Dex, Go)

One durable Dex Flow (`ConversationFlow`, Flow ID `travel-<employee>`) per employee, no Flow timeout, so it can last years.

## Run

```
dexcli dev -dex-port <p> -web-port <q>          # or any Dex Server
export DEX_TEST_SERVICES_URL=...                  # provided services (LLM, flights, policy, booking)
go run ./cmd/travel -dex-address 127.0.0.1:<p> -listen 127.0.0.1:8080
```
Dependencies (Dex SDK `sdk-go` v1.45.17, `blob-cache-go` v0.1.2) are in `go.mod`/`go.sum`.

## Controller (HTTP, JSON)

| Action | Call |
|---|---|
| start | `POST /employees/{id}/start` (idempotent; messages/model also start it on first use) |
| send message | `POST /employees/{id}/messages` `{"text":"..","id":"optional"}` -> 202 |
| Stop | `POST /employees/{id}/stop` `{"turn":<optional seq>}` |
| approve / decline | `POST /employees/{id}/approvals` `{"callId":"..","approve":true}` |
| switch model | `PUT /employees/{id}/model` `{"model":"fast"\|"careful"}` |
| state (reload) | `GET /employees/{id}/state`: phase, pending approval, queued messages, summary, recent messages, model |
| history | `GET /employees/{id}/history?before=<seq>&limit=<=100` newest first; `nextBefore` is the next cursor |
| live answer | `GET /employees/{id}/stream[?token=..]` server-sent events; `id:` is the resume token |

## Design

- State: `turn` (the one answer in progress, also the lock of every conversation write), `history` (AttributeMap, one instance per message, gapless seq: paged by key, never enumerated), `recent` window + `summary` (all the model receives), `inbox` Channel (queued messages, FIFO), `answer` Stream.
- Answer loop: `waitForMessage` -> `callModel` (streams, cancelable, no lock) -> `commitModelResult` (locked) -> text done, or tool request. Read-only tools run in `runReadTool`. `book_flight`/`cancel_booking` park the answer (no active Step) in `awaiting_approval`; the `DecideApproval` RPC (transactional, locked, bound to the call ID, first decision wins) starts `runMutation` atomically.
- Booking/cancel reference = `<flowId>/<callId>` (fixed when the request is saved); gateway timeouts retry with the same reference, so the card is charged/credited once. `request_id` = call ID.
- Stop: transactional RPC that marks the turn stopped, cancels only `callModel`/`runReadTool`, and starts `resolveStopped`. `runMutation` is never cancelled; its result is saved when it finishes (as a notice if the answer already ended). Queued messages are still answered afterwards.
- Compaction: after an answer, if the window exceeds 24 messages `summarize` (fast model) folds the oldest into the summary; the full history stays saved.
- Model switch: `model-pref` is copied into the turn when an answer starts.

## Assumptions

- Approved = admitted: once approved, Stop does not prevent the booking/cancellation.
- Only the first tool call of a model reply is used. At most 8 tool rounds per answer.
- Whole history lives in Dex state (64 MiB per-run budget): fine for tens of thousands of normal messages; an archive outside Dex would be needed for far larger volumes.
- A decline or Stop before running is reported to the model as "not executed".
- No authentication on the controller (employee ID is the path); put it behind your auth.
