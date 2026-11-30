# C20 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).
`products/ai-agent` exists only in Go, Python, and TypeScript, so the third language is Go.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock language model
and travel services (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL` (`travel_services.py`). The TypeScript and Go references still use
in-process fakes until they are ported; a fake there is not the expected shape of a service
call.

## Sources per language

| Language | Files |
| --- | --- |
| TypeScript | `examples/typescript/src/products/ai-agent/` (Flow, model, tools, controller) |
| Python | `examples/python/dex_examples/products/ai-agent/ai_agent_session.py`, `http_routes.py`; `examples/python/ai-agent/` |
| Go | `examples/go/products/ai-agent/workflow.go`, `model.go`, `tools.go`, `controller.go` |

Skill: `skills/dex-sdk/references/core/patterns.md#durable-ai-agents`,
`patterns.md#sequentially-chunked-attributemap`. No design-pattern docs page exists.

## Intended design

`TravelAssistantFlow` (Flow ID `travel-assistant-<employeeId>`):

- Attributes: `conversation-state` (next sequence, summarized range, summary, pending tool
  calls, current turn, stop request), `model-choice`, `pending-approval`; AttributeMap
  `ConversationMessages` (chunked, 100 per chunk); Channels `UserMessages`; ChannelMap
  `ToolApprovals` keyed by tool-call ID; Stream `AnswerText`.
- Steps: `AwaitUserMessage` (WaitFor `UserMessages.ForOne()`) -> `CallTravelModel` (copies the
  model choice, rebuilds input from summary + recent messages, streams text, commits the
  assistant message and tool calls with stable IDs) -> read-only tools in `RunReadOnlyTool` ->
  card tools go to `AwaitToolApproval(callId)` (WaitFor `ToolApprovals[callId].ForOne()`) ->
  `RunCardTool(callId)` (one attempt, reference = call ID) -> back to `CallTravelModel` or to
  `AwaitUserMessage`. `ResolveStoppedTurn` handles Stop. A compaction Step writes the summary
  for an explicit range.
- RPCs: `sendMessage`, `decideToolCall(callId, approve)`, `stopTurn` (cancels `CallTravelModel`
  and `AwaitToolApproval`, schedules `ResolveStoppedTurn`), `setModelChoice`, `getHistoryPage`,
  `getSnapshot`.

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Conversation lasts years, tens of thousands of messages, paged history | Chunked AttributeMap, Dex-owned context |
| Model sees summary plus recent | Summary over an explicit range |
| Booking/cancel need approval of that exact request | Persisted call with stable ID, keyed approval Channel |
| Never twice, timeout after booking, caller reference | One attempt, call ID as reference |
| Messages while working answered in order | User-message Channel, FIFO at input wait |
| Stop ends the answer, started booking finishes | Stop RPC cancels only effect-free Steps; resolution Step |
| Answer shown while written, full state after reload | Stream + committed messages + snapshot RPC |
| Model switch from the next answer | Model-choice Attribute copied at turn start |

## Stage B

Written 2026-11-24 against released packages, versions read from the registries. Base code read
at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`:
`examples/go/products/ai-agent/workflow.go` (Step shapes, keyed approvals, one-attempt write
tool, outcome-unknown recovery), `examples/go/patterns/sequentially-chunked-attribute-map/workflow.go`
(chunk keys and paging), and `examples/typescript/src/primitives/stream/stream-flow.ts`
(buffered text writer). The reference is a hand-written Flow in all three languages, without the
Slack connector and without `dex-agents`.

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Go | `github.com/superdurable/dex/sdk-go` | v1.45.16 | `go list -m -versions` |
| Go | `github.com/superdurable/dex/blob-cache-go` | v0.1.2 | `go mod tidy` (required by sdk-go v1.45.16) |
| Checked, not used | `@superdurable/dex-agents` (npm), `dex-agents` (PyPI), `github.com/superdurable/dex/agents/go/core` | 0.6.17, 0.6.17, v0.6.17 | `npm view`, PyPI JSON, Go module tag `agents/go/core/v0.6.17` |

Why the reference does not use `dex-agents`: the TypeScript and Python `products/ai-agent`
examples build the Flow with `dex-agents` (`createStepwiseAgentSessionFlow`,
`stepwise_agent_session_flow`), so the library owns the Steps, state, and RPCs. The reference is
hand-written so that each rubric item has one readable answer in application code.

Owner decision (2026-11-24): a solution that uses a released `dex-agents` correctly is
acceptable. The rubric grades both shapes; for a library solution the evidence is the
application's configuration and use of the pinned release plus that release's documented
behavior. What 0.6.17 does not cover by default, and the application must show itself:

- Full history after compaction: retention deletes old messages by default
  (`retainedMessageLimit` 1,000 in TypeScript, `retained_message_limit` in Python), and
  `list_agent_messages` and `get_agent_snapshot` load every kept chunk
  (`agents/v0.6.17:agents/typescript/core/README.md`, "Message storage and retention").
- The booking reference: tool code passes the call's idempotency key
  (`<flowId>/<turnId>/<toolCallId>`) to the booking service.
- Stop keeping a started booking: a card tool runs as a single-attempt tool Step; `cancel_turn`
  abandons background tool tasks.
- Go: the Go core v0.6.17 has no compaction and no turn cancellation in its own Steps
  (`agents/go/core/v0.6.17:agents/go/core/README.md`).

`dexcli visualize` is not scored for this case: a library solution may have no local Flow file.

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.48.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm install`, `tsc --noEmit`; `Registry` built | pass; one warning `start_input_unresolved` (the start input is empty) |
| Python | `reference/python/` | pass: install, `compileall`, Flow module import; `Registry(..., allow_async_handlers=True)` built | pass; no diagnostics |
| Go | `reference/go/` | pass: `go build ./...`, `go vet ./...` | pass; warnings `unreachable_step` (`ResolveStoppedTurn` is reached only from the Stop RPC's `NextSteps`) and `unused_resource` (the Stream is written through `NewBufferedTextStream`) |

Design decisions made in Stage B (all languages):

- The model call is split from its commit. `CallTravelModel` holds no lock, so the Stop RPC never
  waits for a model call; it streams text and moves to `CommitModelReply`, which takes the
  turn-state locks and assigns call IDs `call-<sequence>-<n>`. Tool results are committed the same
  way by `RecordToolResult` and `RecordToolFailure`; `RouteNextToolCall` picks the next pending call.
- Turn-state writers (`AwaitUserMessage`, `CommitModelReply`, `RouteNextToolCall`,
  `AwaitToolApproval`, `RecordToolResult`, `RecordToolFailure`, `RecordModelFailure`,
  `CompactConversationHistory`, `ResolveStoppedTurn`) lock `conversation-state`,
  `pending-approval`, and the current message chunk; the Stop RPC locks `conversation-state`.
- Stop: each pending call has a progress (`planned`, `awaiting_approval`, `running`).
  `ResolveStoppedTurn` ends with `DeadEnd` while a card call is running; that call's record Step
  keeps its result and resolves the turn. Exactly one Step flips the turn to `stopped` and returns to
  `AwaitUserMessage`. A model reply that arrives after Stop is not committed.
- Compaction runs before a model call whenever an archived chunk is not yet summarized:
  `CompactConversationHistory` loads that one chunk through per-movement Step options and calls
  the summarizer without a lock, so Stop never waits for it and may cancel it.
  `CommitConversationSummary` takes the turn-state locks, checks that the chunk is still the next
  one to summarize, and records the summary and `summarizedThroughSequence`. When summarizing
  fails after its retries, the failure route reaches the same commit Step without a summary, and
  the turn continues with the older summary. Archived chunks are never deleted, so the full
  history stays pageable. The model input is the summary plus the current chunk's messages after
  that sequence.
- The booking reference is `<Flow ID>/<call ID>`, so two employees never send the same reference.
  `RunCardTool` reads the stop request without a lock before sending the request: a Stop
  committed before that point records the call as canceled; once the request is sent, the call
  has started and finishes. The rubric accepts either outcome for that short window.
- `getHistoryPage` has no static load; the controller loads only the chunk that the page token
  names. The TypeScript and Python approvals accept only a literal `true`.
- The conversation state and model choice have no initial Attributes; the Flow reads missing values
  as an empty conversation and the fast model.
- TypeScript: the model returns an async iterable of text deltas and the reply, so the Step calls
  the buffered writer directly (the analyzer rejects passing the writer to another function).
  Python: the model and tool Steps are `async def`, so the Registry is built with
  `allow_async_handlers=True`.
