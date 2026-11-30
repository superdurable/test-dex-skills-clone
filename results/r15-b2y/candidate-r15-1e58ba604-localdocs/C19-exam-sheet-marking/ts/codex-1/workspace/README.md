# Exam marking with Dex

## Run locally

Use Node.js 22 or 24, the released `@superdurable/dex` SDK pinned in the lockfile, and a compatible Dex Server. Set `DEX_TEST_SERVICES_URL` to the provided scoring service URL from [SERVICES.md](SERVICES.md).

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 npm start
```

The controller binds to loopback. Set `PORT=0` to have the OS select a free port. If you need a Dex Server, run `dexcli dev` in its own terminal with free ports and a separate state directory, then set `DEX_SERVER_ADDRESS` accordingly. For example, if ports 55171 and 55172 are free:

```sh
dexcli dev -dex-port 55171 -web-port 55172 -zd-data-dir .local/marking-data -connectors-mcp=false -open=false
```

`npm run check` builds TypeScript and validates both Flow Definition Graphs when `dexcli` is installed. The generated graphs are in `.local/flows`.

## Controller

| Method and path | Input | Result |
| --- | --- | --- |
| `POST /sessions/:sessionNumber` | `{"sheets":[{"sheetId":"SH-1001","candidateNumber":"C-1001"}]}` | `202` with the session's run ID and the grading number for each sheet. |
| `POST /sessions/:sessionNumber/sheets` | `{"sheetId":"SH-1002","candidateNumber":"C-1002"}` | `202` with the grading number. `429` with `Retry-After` when full. `410` when the session has ended. |
| `GET /sessions/:sessionNumber` | | Session status and counts, including `graded`, `beingGraded`, and `waiting`. |
| `GET /gradings/:gradingNumber` | | The grading job's current attempt and status, score or failure, and most recent successful score if one exists. Available once the sheet is dispatched. |
| `POST /gradings/:gradingNumber/regrade` | Optional `Idempotency-Key` header. | `202` with the same grading number and a new attempt ID. Reuse the same key when retrying the same regrade request. |
| `GET /sessions/:sessionNumber/regrades` | | Progress of the dispatcher for regrades after the marking session ends. |

Send JSON with `Content-Type: application/json`. A station can repeat the same sheet payload while intake is open and receive the same grading number. Reusing a sheet ID with a different candidate number returns `409`. An unknown session or grading job returns `404`.

## Process model and assumptions

- A session number identifies one marking session. The first batch must have 1 to 2,010 sheets with unique sheet IDs. The first ten reserve slots and the rest enter a FIFO queue. Later station submissions carry one sheet each.
- The session's admission RPC and its slot-release Step take the same Dex Attribute lock. A successful admission commits either a waiting entry or a slot reservation. The final release commits `ended` when both counts reach zero. A separate Step archives the snapshot and completes the Dex Flow.
- The `beingGraded` count measures reserved slots, including job dispatch and result reconciliation. `graded` counts sheets with a successful score by the time the session ends. `failed` counts failed initial attempts. The snapshot also records successful and failed regrade attempts during the session.
- A grading number identifies a top-level Dex job that stays available for future attempts. Regrades use the same ten slots and waiting limit while the marking session is open. Once it ends, its final snapshot is preserved and a dispatcher for the same session number applies those limits to later regrades.
- The grading job makes one scoring call per attempt. A confirmed HTTP failure is recorded on the job. If the call ends without a confirmed response, the job holds its slot through a durable cooldown sized to the service's one-hour response bound. A marker can then submit a new attempt by grading number.
