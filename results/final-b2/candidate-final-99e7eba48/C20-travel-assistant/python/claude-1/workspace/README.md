# Travel assistant on Dex (Python)

One durable Flow per employee (`travel-<employee_id>`), `travel_assistant/flow.py`.
Fake services: `travel_assistant/services.py`. Controller: `travel_assistant/controller.py`.

    uv venv .venv && uv pip install --python .venv/bin/python -e .
    dexcli dev -dex-port 8811 &
    .venv/bin/python demo.py 127.0.0.1:8811     # runs every user action, asserts, prints ALL OK
    dexcli visualize --json --out - --schema-version 2.0 --python .venv/bin/python --open=false travel_assistant/flow.py

## How it works
- **Messages**: `send_message` only publishes to a FIFO Channel; the loop head `AwaitUserMessage` takes one at a time, so messages are answered in order after the current answer. Queued ones show in `snapshot().queued_messages`.
- **History**: `HISTORY` AttributeMap, 50 messages per chunk. `current` is the only mutable chunk; a full chunk is copied to an immutable zero-padded key (and to `previous`). Nothing is deleted. `history_page(token)` loads one chunk; follow `older_token`.
- **Model input**: system prompt + cumulative summary + messages with seq >= `summarized_through` (max 60). `SummarizeOlderMessages` folds older messages into the summary.
- **Approval**: charging tools (`book_flight`, `cancel_booking`) store a `PendingApproval` (with a digest of the exact request) and wait on a ChannelMap keyed by call id. `decide_approval` must echo the digest. The pending approval is in `snapshot().approval`, so it survives reload.
- **Never twice**: the caller-chosen reference is derived from the call id; retries after a timeout reuse it. If retries run out, `ReconcileChargeOutcome` looks the reference up and records ok / unknown.
- **Stop**: `stop_answer` cancels `GenerateAnswer` and `AwaitApproval` only, then `ResolveStoppedTurn` (same locks as all writers) keeps committed messages and closes the turn. Charging Steps are never cancelled: one that has started finishes and its result is kept; one that has not started is skipped.
- **Live view**: `ANSWER_STREAM` (best effort). Durable truth is the history.
- **Model switch**: `set_model_mode` writes a preference; a turn copies it when it starts.
