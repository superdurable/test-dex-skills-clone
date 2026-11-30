# Travel assistant

One Dex Flow owns each employee's conversation. A locked dispatch Step starts
queued messages in order and copies the configured model into the answer.
Model and tool calls run outside the lock. Separate locked Steps commit their
results and decide what comes next. Each financial call waits for a decision
bound to its exact request ID. Admission is the durable start of the action.
Provider retries preserve the approved arguments and idempotency reference.

Dex owns the queue, approval, current answer, rolling summary and recent model
context. SQLite archives the transcript to keep growing history outside Dex's
per-run state limit. A retryable archive Step writes immutable entries before
Dex advances the published history cursor. Reads combine the archive through
that cursor with the current Dex entries. Live text comes from a Dex Stream.

## Run locally

Use Node.js 22.18+ or 24 and an accessible Dex Server. The application uses
Node's built-in SQLite support.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 npm start
```

Set `DEX_TEST_SERVICES_URL` to the supplied service base URL before starting.
The controller binds to loopback. Set `PORT=0` to let the OS pick a free
controller port. Startup prints the address and PID after Worker registration.

`TRAVEL_DATA_DIR` defaults to `.travel-data`. Keep its SQLite database on
persistent local storage. Reuse the same archive and Dex state on restart.
The archive and Dex state form one logical backup. This controller and Worker
run together on a single host. The HTTP caller is trusted to provide the
authenticated employee's canonical ID. An employee-facing integration must
derive that ID from its authentication layer.

`npm run check` compiles the application and validates its Flow Definition Graph.
That command requires `dexcli` on the path.

## Controller

All paths are relative to `/conversations/{employee}`. Use a URL-encoded
canonical employee ID. Requests with a body take JSON.

| Method and path | Body or query | Response |
| --- | --- | --- |
| `PUT` (base path) | Empty | Stable `flowId` and `runId`. Repeated starts return the same run. |
| `GET` (base path) | Empty | `selectedModel`, `active`, `pendingApproval`, `financialAction`, `queuedMessages` and `historyThrough`. |
| `POST /messages` | `{"text":"Find me a flight"}` | `202` with `messageId`. The optional `Idempotency-Key` header supports retries within Dex's request-ID retention window. |
| `PUT /model` | `{"model":"careful"}` or `{"model":"fast"}` | The selected model. The active answer keeps the model it started with. |
| `POST /approval` | `{"approvalId":"…","decision":"approve"}` or `"decline"` | `200` for the first accepted decision on that request, `409` for a stale or already-decided request. |
| `POST /stop` | `{"turnId":"…"}` using `active.turnId` | `{"stopped":true}` if the specified answer was stopped. |
| `GET /history` | Optional `limit` (default 50, max 100) and `before` | Latest page by default. Entries within the page are chronological. Pass `nextBefore` back as `before` for the next older page. |
| `GET /live` | Optional opaque `after` cursor | One draft snapshot with `nextAfter`, or `204` after the long-poll timeout. Pass `nextAfter` back as `after`. An empty cursor starts at the oldest retained draft. |

Use `PUT /conversations/alex` to start, then send messages to
`POST /conversations/alex/messages`. On reload, read the state and latest
history page. The approval state contains the exact tool name, arguments,
request ID and provider reference to present to the employee. Queue order
is the order Dex accepts messages. A full queue returns `429` and a message
can contain up to 8,000 characters.

While live, replace the displayed draft with each matching snapshot. Match
`turnId` and `generation` to the generating answer and use the newest
`attempt` if the model retries. Clear the draft when state shows Stop or
completion and read the committed history. The Stream is best-effort.
Completed text, tool requests, decisions, and outcomes are saved. An
interrupted draft is represented in history by a stopped entry.

## Workflow choices

- The first model is `fast`. The model switch takes effect when Dex removes
  the next message from the queue.
- A pending approval holds the current answer open. Stop can end that wait.
  An approved action starts at the durable admission commit. If Stop follows
  that commit, the action settles and saves its outcome before the queue
  advances. Stop takes effect on the answer immediately.
- Booking and cancellation retries reuse the exact provider reference and
  approved request ID. If the retry budget runs out with an ambiguous
  outcome, history exposes the reference for reconciliation.
- Recent model context contains up to eight turns, with bounded excerpts.
  Older turns feed a rolling summary. The complete transcript is retained
  independently from the model context.
