# Travel assistant

One open Dex Flow per employee owns the FIFO inbox, current turn, model preference, approvals, bounded recent history, and rolling summary. Short state transitions share a lock. The model and provider calls run in separate Steps, so a slow request leaves Send, Stop, and model switching available.

The turn copies the model preference when it takes the next message. A proposed card action is saved with a stable ID and immutable arguments. Only the matching approval RPC can admit it. Admission commits before the provider call, and every retry uses the same booking reference. Stop cancels the model and read-only tools and saves a stopped answer. An admitted card action settles in its own Step, saves its result, and then releases the inbox.

Between turns, older transcript entries are summarized and archived in SQLite, which holds the immutable transcript prefix beyond Dex's bounded active state. The archive write is idempotent by conversation and sequence. Dex advances the archive watermark and removes the archived entries only after SQLite commits. Readers use that watermark to join the archived prefix to Dex's current tail without gaps or duplicates. The Dex Stream carries transient drafts. Saved history is the source for completed and stopped turns.

## Run locally

Use Node.js 24 and an existing Dex Server. Keep the Dex Server's state directory and the application's data directory across restarts. Run one copy of this application with a persistent local disk for the archive.

```sh
npm ci
npm run build
# Set DEX_TEST_SERVICES_URL to the provided service base URL.
DEX_SERVER_ADDRESS=127.0.0.1:8801 TRAVEL_PORT=8090 npm start
```

The controller binds to loopback. It assumes a trusted caller supplies the canonical, authenticated employee ID. An employee-facing frontend would enforce identity at its own server boundary. `TRAVEL_DATA_DIR` defaults to `.travel-data`. Use a separate data directory when connecting to a different Dex Server. A backup needs both the Dex data and the transcript database.

## Controller

Paths below are relative to `/employees/{employee}/conversation`. Mutation bodies are JSON.

| Method and path | Input and result |
| --- | --- |
| `PUT /` | Open or reopen the employee's conversation at the base path without a trailing slash. Returns `employee`, `flowId`, and `runId`. |
| `GET /` | Read the base path without a trailing slash for model preference, active turn, pending approval with exact arguments, the FIFO queue, and the latest history sequence. |
| `POST /messages` | Send `{"text":"Find a flight"}`. Returns HTTP 202 with `turnId`. |
| `POST /model` | Send `{"model":"careful"}` or `{"model":"fast"}`. The next turn to start uses that model. |
| `POST /approval` | Send `{"requestId":"<pending ID>","approve":true}` to approve the displayed request or use `false` to decline it. |
| `POST /stop` | Send `{"turnId":"<active turn ID>"}`. The turn ID prevents a delayed Stop from interrupting a later answer. |
| `GET /history?limit=30` | Read saved entries newest first. Use the returned `nextBefore` as the next request's exclusive `before` cursor. A null cursor ends pagination. |
| `GET /drafts` | Read the latest live draft and the opaque `cursor`. |
| `GET /drafts?cursor=...` | Long-poll for the next draft update. Reuse the returned cursor, including an empty cursor. A null update means there is no current draft in that response. |

`GET /health` reports Worker readiness. Stale approval and Stop actions return HTTP 409. The controller accepts an optional `Idempotency-Key` header on mutations. Reuse it for retries of the same action within Dex's recent request window. The approval check remains bound to its request ID after that window expires.

On reload, fetch the snapshot and first history page. Continue paginating from the returned cursor. A live draft update is full replacement text tagged with turn, segment, and attempt. Apply it only to the matching active answer and refresh the snapshot and history when the answer ends. Stream drafts can disappear on restart. Final answers, Stop markers, and tool outcomes are saved.

Messages enter the FIFO in acceptance order. For rapid sends, a caller that needs to enforce local ordering can submit one request at a time until each is accepted. The waiting queue holds up to 128 messages, with an 8 KiB limit per message. Stop takes effect on the answer as soon as it commits. An already admitted card action can finish or retry using the same reference, and the next queued answer starts after its result is saved.

## Check the source

```sh
npm run check
dexcli visualize src/flow.ts --language typescript --typescript-compiler node_modules/typescript --json --out -
```
