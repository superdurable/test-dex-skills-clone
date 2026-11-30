# Travel assistant: implementation status and design

This is an incomplete implementation. `travel/services.go` contains fixed, local service functions and an in-memory booking-service simulator. There is no Dex Flow, controller, streaming, or runnable application yet. Do not use this code for bookings or card transactions.

## Assumptions

- One stable Flow ID is derived from an authenticated employee ID. The caller must establish employee identity and authorize every operation on that Flow.
- The controller is a trusted server-side boundary; no UI is required.
- A message starts a turn only after the preceding turn has resolved. A model change affects a turn when that turn starts. A rejected approval is recorded as a tool result and the model may continue.
- Stop revokes an approval that has not dispatched. If a financial operation has dispatched, the visible answer stops immediately but its outcome remains pending until reconciliation finishes; the next answer must not obscure it.
- The fixed functions simulate services, not real bookings or card charges. The simulator's reference ledger is process-local and is not a durability or exactly-once guarantee.

## Required custom Flow

Use released `github.com/superdurable/dex/sdk-go` primitives. A single long-lived employee Flow owns a FIFO Channel of user messages, a small locked turn Attribute, a current model setting and a per-turn snapshot of the setting, a pending approval Attribute, and paged transcript AttributeMap chunks. The current chunk alone is mutable; archive full chunks under deterministic sequence keys. Read pages by key without loading the whole history. A cumulative summary has an explicit covered sequence; context rebuilding loads that summary plus a bounded recent window. Full transcript chunks are never deleted. Server active state limits must be sized for the expected transcript or an external durable archive must own older pages; unbounded years of data cannot fit a finite limit.

The input RPC publishes messages to the Channel. The waiting Step consumes one at a time, snapshots the model selection, and starts the model Step. Persist assistant tool calls and exact arguments before approval or execution. Approval must match the current call ID and request digest, be accepted only once while pending, and be committed under the same turn lock used by Stop and dispatch. An approval ChannelMap keyed by call ID wakes only the matching wait. Stop records the active turn ID under that lock, cancels only safe model and waiting Steps, clears a pending approval and schedules idempotent turn resolution. A financial Step must not be canceled; it checks the stop state on completion, records its result, and resolves without producing more answer text. All loop boundaries must check Stop to cover races with a committing model call.

Each financial request needs a stable, caller-chosen provider reference based on the Flow, turn, and call identities. For booking, query by reference before resending after an uncertain outcome, and retry only if the real provider contract establishes a safe result; otherwise record outcome unknown and require reconciliation. A reference alone does not prove provider idempotency. Cancellation also needs a real provider idempotency or reconciliation contract before it can be guaranteed not to run twice. The in-memory stub demonstrates reference binding only within one process and does not establish either contract.

Persist completed messages and results. Use a Dex Stream for best-effort text deltas; a reload reads saved transcript pages and pending approval from durable state. Stream loss or cancellation must never be treated as the record.

## SDK finding

The released Go Agents core v0.6.16 README explicitly lists turn cancellation and compaction as unsupported for Go Workers; its session-limits reference also states that Go sends every stored message to the model. It therefore cannot be configured to meet this request. The lower-level Dex Go SDK supports a custom implementation, but that implementation has not been completed here.
