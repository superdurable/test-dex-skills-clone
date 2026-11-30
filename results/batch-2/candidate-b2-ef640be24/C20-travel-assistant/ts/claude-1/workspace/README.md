# Travel assistant on Dex (TypeScript)

One durable `TravelAssistantFlow` per employee (`travel-assistant-<employeeId>`), started idempotently.
External services are fixed-result functions in `src/services.ts`.

| File | Purpose |
| --- | --- |
| `src/flow.ts` | the Flow: Steps, state, RPCs |
| `src/controller.ts` | minimal controller: start, every user action, every read |
| `src/demo.ts` | end-to-end run of every action against `dexcli dev` |
| `src/services.ts`, `src/types.ts` | fake services (with a ledger of charges), shared types |

Run: `dexcli dev` (own ports), then `DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:<port> npm run demo`.

## Controller

| User action / read | Method | Flow RPC |
| --- | --- | --- |
| open conversation | `startConversation` | start with stable ID + request ID |
| send a message (also while answering) | `sendMessage(employee, text, clientMessageId)` | `sendMessage` (transactional, deduped by request ID) |
| Stop | `stopAnswer(employee, turnId)` | `stopAnswer` |
| approve / decline | `decideApproval(employee, approvalId, approve)` | `decideApproval` |
| fast / careful | `setModelPreference` | `setModelPreference` |
| reload: turn, pending approval, queue | `getState` | `getAssistantState` |
| history, page by page | `getHistoryPage(employee, token)` then `olderPageToken` | `getMessagesPage` |
| live words | `readLiveText`, `readTurnEvent` | Streams (best effort) |

## How the requirements are met

- **Order.** Messages go to one FIFO Channel. A single loop takes one at a time; the next is taken only after the
  answer closes. Queued messages are visible in `getState().queued` and enter history when their answer starts.
- **Approval of the exact request.** The model's tool call is stored in `turn.pendingApproval` (shown after reload).
  The decision carries only an ID; the Step runs the stored request. `decideApproval` marks it `decided` under the turn
  lock, so a double click cannot publish twice.
- **Never twice.** The approval is consumed once. `ExecuteWriteTool` uses a reference derived from Flow ID and tool-call ID,
  identical on every retry, and the service dedupes on it. If a timeout leaves the outcome unknown, retries reuse the
  reference; if retries run out, `RecoverWriteTool` looks the reference up and reports booked / not run / unknown.
- **Stop.** `stopAnswer` runs under the turn lock. In phases model, read tool, approval it cancels only those Steps (none
  has an effect) and schedules `ResolveStoppedTurn`, which closes unanswered tool calls and records the stop. In phase
  `effect` it cancels nothing: the booking/cancellation finishes, `CommitToolResult` always saves its result, then the
  answer ends. An `epoch` counter makes Steps that Stop overtook end as dead ends, so only one thread of control exists.
  `CallModel` takes no lock, so Stop is never blocked by a long model call.
- **History and context.** Messages are in 50-message chunks: `current`, `prev`, `toSummarize` plus immutable archive keys
  (12-digit first seq) for paging. Steps load only the fixed three instances; a page loads one key. The model gets the
  summary plus messages after `summary.throughSeq` (at most ~150). Compaction summarises chunks that left the window and
  never deletes history. All appends are done by short Steps under one lock set, one writer at a time.
- **Screen.** Live words: `answer-text` Stream (buffered). Everything durable (history, pending approval, queue) comes from
  Attributes/RPCs, so a reload loses nothing but unsaved partial words.
- **Model switch.** `AwaitUserMessage` copies the preference into the turn when the answer starts.

## Known limits

- A message leaves `queued` a moment before it appears as the open turn (the Wait consumes it first). A UI should not treat
  that instant as "lost".
- A stopped answer's streamed partial words are not saved; history records "Answer stopped by the employee."
- One Flow run accumulates Step history for years. Dex's behaviour at that scale is untested here, and there is no
  run-rollover.
- Retry intervals must be whole seconds (the SDK rejects 500 ms).
- Only `demo.ts` exercises the code (a happy-path run of every action); there are no unit tests or crash-recovery tests.
