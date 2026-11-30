# Dex travel assistant

One open Dex Flow per authenticated employee owns the FIFO inbox, selected model, current turn, approval, and recent model context. Selecting a model takes effect when the next queued turn begins. A model call is cancellable and streams previews through Dex. Short state transitions serialize Stop, model results, and approvals under a lock. A successful approval commits the exact request and schedules its financial Step atomically. That commit defines when the operation starts. Stop cancels generation and read-only tools, invalidates any waiting approval, and leaves a scheduled financial operation to finish and record its result. Queued turns begin after the current turn settles.

The travel provider deduplicates financial calls by the stable reference assigned to the approved request. A timeout retries with the same reference. An exhausted retry is recorded as an unknown outcome for reconciliation. SQLite archives completed transcript messages outside the Dex active-state budget. Archive writes are idempotent, and readers only see archived rows through the watermark committed in Dex. Dex retains a rolling summary and a bounded recent window separately from the full transcript.

## Run

Use Node.js 24 and a running Dex Server. The project pins the released `@superdurable/dex` package.

```sh
npm ci
npm run check
DEX_SERVER_ADDRESS=127.0.0.1:8801 TRAVEL_PORT=4400 npm start
```

`npm run check` builds the TypeScript and validates the Flow Definition Graph with `dexcli`. Set `DEX_TEST_SERVICES_URL` to the supplied service base URL before starting. The controller binds to loopback. `TRAVEL_DATA_DIR` defaults to `.local/application` and holds the SQLite transcript and SDK blob cache. Run one controller/Worker instance with a persistent local disk. Preserve both the Dex state and the SQLite database across restarts.

## Controller

All routes are relative to `/employees/<employee-id>/conversation`. Mutation bodies are JSON. The employee ID must come from authenticated caller context when deploying behind a company gateway. The local controller trusts its caller to supply that identity.

| Method and path | Body or query | Response |
| --- | --- | --- |
| `POST /start` | No body required | Stable `flowId` and `runId`. Safe to repeat. |
| `POST /messages` | `{"text":"Search for flights"}` | `messageId` when stored in the FIFO. |
| `POST /model` | `{"model":"careful"}` | Sets the model for the next answer. `fast` is the default. |
| `POST /approval` | `{"requestId":"…","decision":"approved"}` | Approves that exact persisted request. Use `denied` to decline. |
| `POST /stop` | `{"turnId":"…"}` | Stops that turn. The ID prevents a stale Stop from affecting a later answer. |
| `GET` base route | `?limit=30&before=…` | Current model, turn, approval, queue, and a newest-first history page. Pass `nextBefore` to read the next older page. |
| `GET /live` | `?latest=1` on reload or `?resumeToken=…&waitMs=10000` to follow updates | `preview` and a `resumeToken`, including when the preview is empty. |

```sh
conversation=http://127.0.0.1:4400/employees/alex/conversation
curl -fsS -X POST "$conversation/start"
curl -fsS -X POST "$conversation/messages" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: alex-message-001' \
  -d '{"text":"Please book a flight"}'
curl -fsS "$conversation"
```

The snapshot exposes the complete approval arguments and request ID. Send the ID with the employee's explicit decision. A stale or mismatched approval returns HTTP 409. Stop likewise requires the current turn ID. Optional `Idempotency-Key` headers deduplicate retries of the same logical mutation within Dex's rolling request window. Use a fresh key for each new action. The FIFO orders messages by server acceptance, so submit sends in order when the caller requires that same order in the conversation. The inbox holds up to 100 waiting messages.

On reload, fetch the saved snapshot and page backward through history as needed. Use `/live?latest=1` to pick up any retained preview of the active generation. Each preview is a replacement text snapshot identified by turn, round, and attempt. Follow its resume token with long polls and replace the preview with durable state when its turn or round ends. A successful Stop clears the preview immediately. Completed text, approvals, tool results, and stop markers appear in saved history. Incomplete streamed text is transient.

## Operational assumptions

- A financial operation starts when Dex commits approval and schedules its provider Step. Stop ends the answer immediately and queued turns resume after the financial result is recorded. During a prolonged provider failure, the saved outcome is marked unknown with the original reconciliation reference.
- The model receives a rolling summary, at most eight recent completed turns of bounded size, and the active turn. The archive keeps the original transcript entries independently of model compaction.
- History uses exclusive sequence cursors, so new messages can arrive while older pages are being read. The SQLite archive can be ahead of Dex during retry or restart. The controller serves those rows only after Dex commits their watermark.
