# Travel assistant on Dex (Go)

One durable Flow per employee (`travel-<employee>`), `TravelConversationFlow` in `app/`.
Build: `go build -o bin/controller ./cmd/controller`.

Run (own Dex dev server, free ports, own state dir):

    dexcli dev -dex-port 18801 -web-port 18802 -open=false -zd-data-dir $PWD/.local/zd
    bin/controller --dex-address 127.0.0.1:18801 worker &          # needs DEX_TEST_SERVICES_URL
    bin/controller --dex-address 127.0.0.1:18801 start   --employee alice
    bin/controller ... send    --employee alice --text "book a flight"   # [--id X] makes retries count once
    bin/controller ... state   --employee alice      # flow status, turn, waiting approval, queued messages, newest history
    bin/controller ... approve --employee alice --request-id <id> [--hash <h>]   # or: reject
    bin/controller ... stop    --employee alice
    bin/controller ... model   --employee alice --model careful
    bin/controller ... history --employee alice [--before SEQ | --after SEQ] [--limit N]
    bin/controller ... stream  --employee alice [--wait 30s]   # live answer deltas

## Design
- **History**: one AttributeMap instance per message (`messages`, key = zero-padded seq), plus
  `conversation-meta` {nextSeq, summary, summarizedThrough}. Pages are read with Client Attribute
  reads (no Worker, no Flow event history involved). The model gets summary + messages after
  `summarizedThrough` only. A `Summarize` step (the model's "summarize" request) runs between
  answers once `--summary-threshold` (default 30) older messages are uncovered.
- **Queue**: `inbox` Channel (FIFO). The loop head `AwaitMessage` takes one message per answer.
  Queued messages stay pending (visible via `GetSnapshot`) until their turn.
- **Turn** (`turn-state`, locked by every writer): CallModel (streams to the `answer` Stream,
  no lock, cancelable) -> CommitModelResult -> RunReadTool | AwaitApproval -> ExecuteWriteTool
  -> CommitToolResult -> next model call. Tool call IDs are our own (`flow.tTURN.iITER.cN`).
- **Approval**: a write call is `awaiting_approval`; `DecideApproval` (transactional, locked)
  flips it to `decided` once and publishes the decision; `AwaitApproval` admits it (`admitted`) in
  one locked commit, and only then does `ExecuteWriteTool` run. The booking reference is the call's
  own ID, so timeouts/retries/overlaps are one booking at the service. Exhausted retries record an
  "unconfirmed" tool result instead of guessing.
- **Stop**: `StopAnswer` (locked) sets `stopRequested`, cancels only CallModel/RunReadTool/
  AwaitApproval and starts `ResolveStoppedTurn`. An admitted write is not canceled; its commit step
  records the result and then closes the turn. Un-admitted calls get a "canceled" tool message.
  Queued messages are still answered afterwards.
- **Model switch**: `model-choice` Attribute, copied into the turn at its start.

## Assumptions
- Stopped partial text is not saved (only the Stream had it); a "Stopped by the employee." notice is saved.
- A pending approval blocks later messages until decided or stopped (no expiry).
- Whole history lives in Attributes (64 MiB state budget per run, ~hundreds of thousands of short
  messages); beyond that, archive externally. Inbox holds at most 1000 waiting messages.
- Employee identity = the `--employee` value; no authentication.
- RPC lock conflicts (stop/approve racing a short Step) are retried by the controller with the same request ID.
