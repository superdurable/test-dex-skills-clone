# Travel assistant on Dex (Python)

One durable Flow per employee (`travel-<employee_id>`, never closes). `dex-python-sdk` 1.45.17.
All external services (model, flight search, policy, booking, cancellation) are fixed-result
fakes in `travel_assistant/services.py`.

## Run

```bash
dexcli dev -open=false                      # note the Server address it prints (default 127.0.0.1:8801)
uv run python -m travel_assistant --server 127.0.0.1:8801 serve      # Worker
uv run python -m travel_assistant --server 127.0.0.1:8801 start emp1
uv run python -m travel_assistant --server 127.0.0.1:8801 send emp1 "book UA100"
uv run python -m travel_assistant --server 127.0.0.1:8801 snapshot emp1   # shows the waiting approval
uv run python -m travel_assistant --server 127.0.0.1:8801 approve emp1 CALL_ID   # or reject / stop emp1 TURN_ID
uv run python -m travel_assistant --server 127.0.0.1:8801 model emp1 careful
uv run python -m travel_assistant --server 127.0.0.1:8801 history emp1 [TOKEN]
uv run python -m travel_assistant --server 127.0.0.1:8801 tail emp1       # live answer text
```

Tests (real Dex Server; default `127.0.0.1:18801`, override with `DEX_SERVER`):
`dexcli dev -dex-port 18801 -web-port 18802 -open=false -durability process-crash-safe`, then `uv run pytest`.

## Files

- `flow.py` – the Flow, Steps, RPCs, persistence. `controller.py` – start, every user action, every read.
- `app.py` – Worker/Client wiring. `__main__.py` – CLI over the controller.

## How each requirement is met

| Requirement | Design |
| --- | --- |
| Messages while busy, in order | `send_message` only validates and publishes to the `user-messages` Channel (request id = message id, so a retry applies once). The single `AwaitMessage` Step takes one message per answer, FIFO. |
| Approval of the exact request, never twice | A booking/cancel tool call is stored in the `turn` Attribute (`open_call`) and shown in the snapshot. `decide_approval` only publishes if its `call_id` matches. `ExecuteWriteTool` runs the *stored* call, only from status `executing_tool`, and a stale/duplicate decision is ignored. |
| Booking service times out after booking | Reference = `<flow_id>:<call_id>`, identical on every retry (5 attempts, SYNC durability). The service dedupes on it, so one charge. After retries are exhausted `RecordToolFailure` looks the reference up and records what really happened. Cancellation uses `cancel:<reference>` the same way. |
| Stop | `stop_answer` (transactional) records the turn id, cancels only `CallModel`, `RunReadTool`, `AwaitApproval`, `CompactHistory`, and schedules `ResolveStoppedTurn`. `ExecuteWriteTool` is never cancelled: it finishes, saves its result, and the next Step sees the stop and resolves. Resolve is idempotent, closes unanswered tool calls, adds a note, and the queue then continues. A write that was approved but not yet started is skipped. |
| Tens of thousands of messages | History is a sequentially chunked AttributeMap: `current`, archived chunks keyed by zero-padded first sequence, and `previous` (copy of the newest archive). Steps load only `current` and `previous`; `history_page(token)` reads exactly one chunk with one Client Attribute read, newest page first via `older_page_token`. Nothing is deleted. |
| Model gets summary + recent | `CompactHistory` folds older messages into `summary` (cut on a user message) once more than `compact_at` are unsummarized. `config` validation guarantees the unsummarized window always fits in `current`+`previous`. |
| Live answer, reload | Tokens go to the best-effort `answer-text` Stream (buffered writer); lifecycle events to `turn-events`. Everything durable is in Attributes; `get_conversation_snapshot` returns newest messages, queued messages, waiting approval, turn and model in one read. |
| Fast/careful switch | `set_model` writes `model-choice`; `AwaitMessage` copies it into the turn, so it applies from the next answer. |

Locks: every Step that writes state/history takes the `turn` lock; no RPC takes it (RPCs never wait behind a long model or booking call). History is written only by Steps.

Known limits: a Stop discards the partial text of the cancelled answer (it was only streamed); a decision
arriving in the instant between two clicks can leave one stale message in the approval Channel, which the
next approval wait ignores by call id.
