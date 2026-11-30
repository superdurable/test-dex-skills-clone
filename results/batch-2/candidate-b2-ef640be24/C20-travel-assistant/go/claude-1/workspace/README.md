# Travel assistant on Dex (Go)

One durable Flow per employee (`TravelConversationFlow`, Flow ID `travel-<employeeId>`).
SDK: `github.com/superdurable/dex/sdk-go` v1.45.16.

```
travel/       the Flow (flow.go: Steps, RPCs, state), history chunks, service interfaces, Worker bootstrap
fakes/        fixed-result model, summarizer, flight search, policy, booking service
controller/   starts the Flow, triggers every user action, reads state (Go API + HTTP)
cmd/travel/   Worker + HTTP controller in one process
```

## Run

```
dexcli dev                                   # prints the Server address (default 127.0.0.1:8801)
go run ./cmd/travel -dex 127.0.0.1:8801 -listen 127.0.0.1:8080
DEX_SERVER_ADDRESS=127.0.0.1:8801 go test ./controller/ -count=1 -v    # real-Server journeys
dexcli visualize travel/flow.go --schema-version 2.0 --json --out /tmp/viz/travel   # valid: true
```

`X-Employee-ID` stands in for the identity a real gateway would authenticate. It is the only input to the Flow ID.

| Action | Endpoint | Controller method |
| --- | --- | --- |
| start (idempotent) | `POST /conversation/start` | `StartConversation` |
| send message | `POST /messages {messageId?, text}` | `SendMessage` |
| Stop | `POST /stop {turnId}` | `Stop` |
| approve / decline | `POST /approval {callId, requestDigest, approved}` | `Decide` |
| fast / careful | `POST /model {model}` | `SetModel` |
| reload screen | `GET /snapshot` | `Snapshot` |
| older history | `GET /history?token=` | `HistoryPage` |
| live answer / events | `GET /answer?resume=`, `GET /events?resume=` | `ReadAnswer`, `ReadEvents` |

## How the requirements are met

- **Ordered messages.** `SendMessage` only validates and publishes to the `user-messages` Channel (FIFO, no locks, so concurrent sends never conflict). `AwaitMessage` takes one at a time, so each is answered after the current answer. Queued messages show in the snapshot.
- **Approval, exactly once.** `NextTool` stores the exact request and a digest in `Turn.Approval`. `AwaitApproval` waits on a per-call ChannelMap queue and holds no lock. `DecideApproval` checks call ID and digest, accepts one decision, and rejects stale or conflicting ones. `StartEffect` then runs the call from the approval record, not from the decision message. A declined or stopped request never reaches the booking service.
- **Never twice, timeout-safe.** `ExecuteEffect` calls the booking service with reference `<flowId>/<callId>`, fixed by durable identity, so each retry reuses it and the service applies it once. If retries run out, `RecordEffectUnknown` records "outcome unknown" with that reference and never re-issues the call. Tests assert the service's real effect count is 1 after a post-booking timeout.
- **Stop.** `StopAnswer` records the request under the Turn lock, cancels only the Steps without external effects (`CallModel`, `RunReadTool`, `AwaitApproval`), and schedules `ResolveStoppedTurn`. If `Turn.Effect` is set, a booking or cancellation has started: nothing is cancelled and `CommitToolResult` saves the result, then ends the answer. Every commit Step re-checks the turn ID and stop flag under lock, so a late Step from an ended answer is a dead end. Text streamed before Stop is not saved.
- **Long history.** Messages live in a sequentially chunked AttributeMap (50 per chunk, tokens are zero-padded first sequence numbers, nothing deleted). `GetHistoryPage` loads exactly one chunk, and the snapshot loads only `current`. The model receives `summary + last 30 messages after the summary`. `CompactHistory` summarizes when more than 40 messages are unsummarized, and `CommitSummary` writes the summary and the range it covers. `prev` is a copy of the newest archived chunk. Steps can only load fixed instance names, so this lets the recent window cross a chunk boundary with two static loads.
- **Screen.** Live text goes to the `answer-text` Stream (buffered writer) and lifecycle events to `turn-events`. Both are best effort. After a reload, `GetSnapshot` returns the newest page, the Turn (including any waiting approval), the model setting and the queued messages in one read.
- **Model switch.** `SetModelPreference` writes an Attribute. `AwaitMessage` copies it into the Turn when an answer starts, so a switch applies from the next answer.

## Known limits

- One Flow run per employee for years means one ever-growing Dex event history (several Step executions per answer). The skills document no continue-as-new for the Flow; check the Server's history and state limits against expected volume before production.
- Messages queued but not yet answered are in the Channel, not in history. They appear in history when answered.
- Dex Web is the management UI (`dexcli dev`); `GetDexDisplay` shows employee and model. Authentication and the real model, booking, flight and policy services are stubs.
