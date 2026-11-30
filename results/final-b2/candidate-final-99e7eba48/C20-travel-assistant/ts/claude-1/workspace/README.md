# Travel assistant on Dex (TypeScript)

One durable `TravelConversationFlow` per employee (Flow ID `travel-<employeeId>`).

- `src/flow.ts` – the process (Steps, RPCs, state). `src/types.ts` – layout and types.
- `src/services.ts` – external services as fixed-result fakes (model, summarizer, flight search, policy, book, cancel).
- `src/controller.ts` – minimal controller: `startConversation`, `sendMessage`, `decideApproval`, `stop`, `setModel`, `getState` (reload view), `getHistoryPage`, `watchAnswer` (live stream).
- `src/app.ts` – Registry/Worker/Client wiring. `src/demo.ts` – scenario against a real local server.

Run: start `dexcli dev`, then `DEX_FLOW_SERVICE_ADDRESS=<printed server address> npm run demo`. `npm run typecheck` also passes.

## Design
- **Order**: messages are published to a FIFO Channel; `AwaitUserMessage` takes one per answer. Duplicate sends (same `messageId`) are dropped.
- **History**: sequentially chunked AttributeMap, 100 messages per chunk, key = zero-padded first sequence. A Step loads or locks only the chunks it touches; `getHistoryPage` loads one chunk. Nothing is ever deleted.
- **Model context**: summary + messages after `summarizedThrough`. When 60 are unsummarized, all but the newest 20 are summarized.
- **Approvals**: `RequestApproval` stores the exact call in `session.approval`; `AwaitApproval` waits with no deadline, so it survives reloads. The executed request is the stored one, not the decision payload. Stale or duplicate decisions are ignored.
- **Never twice**: the approval is consumed once; booking/cancel use `<flowId>:<toolCallId>` as the service reference on every attempt and recovery; execute is `sync` durable. After retries are exhausted, `RecoverBooking`/`RecoverCancellation` repeat once with the same reference, otherwise they record an "unknown outcome, do not rebook" result.
- **Stop**: transactional RPC under the session lock. It cancels only model calls, read-only tools, approval waits and routing. Once approval is committed (`executingCallId`), the card operation is never canceled; its result is recorded and then the answer is resolved. Unstarted calls get "canceled" results.
- **Model switch**: `modelPreference` is copied into the turn when the answer starts.
- **Live view**: `answer-text` (buffered text) and `turn-events` Streams; best effort. Durable truth is in Attributes (`getState`).

## Assumptions
- The cancel service also dedupes on a caller reference; the booking service returns the same booking for a repeated reference.
- No deadline on approvals (a request can wait for years). Messages have no timestamps (no wall clock in the process).
- A queued message is stored in history when its answer starts; until then it is listed in `snapshot.queued`.
- Max 4 tool calls per model answer. Stop during a started card operation lets it finish, even if it had not yet reached the service.
- The Flow records every Step execution in Dex history; for multi-year, very high volume use confirm Dex history retention/offload settings (`FlowConfig.historyWindowEvents`/`offloadHistory`) with operations. Not tuned here.
- `dexcli visualize` does not list TypeScript in this installed CLI, so FDG output was not generated; `dex:` directives are on every Step.
- Real model/auth/HTTP layers are out of scope.
