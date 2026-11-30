# Dex travel assistant

The Go Worker runs one indefinitely open `TravelConversation` Flow per
employee. The accompanying loopback HTTP controller starts and reads the Flow,
invokes user actions, and serves live draft events.

## Run locally

Use Go 1.24 or newer and a Dex Server compatible with the pinned Go SDK
v1.45.16. To start your own server, choose free ports and a dedicated state
directory. Run Dex in one terminal.

```sh
dexcli dev --dex-port 8801 --web-port 8802 --zd-data-dir "$PWD/.local/dex-state" \
  --connectors-mcp=false --open=false
```

Run the controller in another terminal with `DEX_TEST_SERVICES_URL` set to the
provided URL.

```sh
make build
./travel-assistant -dex-address 127.0.0.1:8801 \
  -listen 127.0.0.1:8080 -data-dir .local/app
```

`make check` checks Go formatting, runs the Go checks, renders and validates the
Dex graph, and builds the controller. It requires `dexcli` and `jq`.

## Controller

The routes are scoped to `/conversations/{employee}`. The employee is a
stable, case-sensitive identity. Send JSON bodies with
`Content-Type: application/json`. `GET /healthz` reports Worker readiness.

| Method and path | Body or parameters | Behavior |
| --- | --- | --- |
| `POST /conversations/{employee}` | Empty | Open or recover the employee's single conversation. |
| `GET /conversations/{employee}` | Empty | Read the current phase, model setting, active turn, pending approval, queued messages, and current saved messages. |
| `POST /messages` | `{"text":"Find a flight from SFO to JFK"}` | Accept a message and return its `turn_id`. |
| `POST /approval` | `{"request_id":"…","approve":true}` | Approve the exact pending request after displaying its tool and arguments. Send `false` to decline. |
| `POST /stop` | `{"turn_id":7}` | Stop the indicated active answer. A stale turn ID cannot stop a later answer. |
| `PUT /model` | `{"model":"careful"}` | Select `fast` or `careful` for the next answer that starts. |
| `GET /history` | `limit=50`, optional `after` or `before` | Page saved history by exclusive sequence. Defaults to the latest page. |
| `GET /events` | Optional `Last-Event-ID` header or `after` query | Open the resumable server-sent draft stream. |

```sh
conversation=http://127.0.0.1:8080/conversations/alex
curl -fsS -X POST "$conversation"
curl -fsS -H 'Content-Type: application/json' -H 'Idempotency-Key: alex-message-1' \
  -d '{"text":"Find a flight from SFO to JFK"}' "$conversation/messages"
curl -fsS "$conversation"
curl -fsS "$conversation/history?limit=20"
curl -NsS "$conversation/events"
```

The history page contains messages in chronological order. Use
`previous_before` for an older page or `next_after` for a newer page when
those cursors are present. Use `after=0` to start from the oldest message.
Queue order is the order in which Dex accepts messages. A caller that sends
concurrent requests can use the returned turn IDs to see that order.
`Idempotency-Key` is optional for actions with JSON bodies. Reuse it only
with the same request body when retrying that action. Dex retains its latest
1,000 request IDs per run. Approval and Stop also check their business IDs,
so an old approval or Stop stays stale after that deduplication window.

On reload, fetch state and the latest history page. Each draft event contains
the current complete draft for a `turn_id`, `generation` and `attempt`.
Replace the displayed draft with each matching event. Use `active` and
`phase` to ignore events from completed or stopped answers. Once a generation
finishes, use the saved transcript. Drafts are best-effort, and a stopped
generation keeps the transcript committed up to that point.

## Lifecycle and storage

- A short locked Step starts each queued answer and captures its model.
  A pending approval pauses that turn. Later messages can still enter the
  durable queue.
- Dex stores each proposed payment request with the exact arguments, a
  unique approval ID and a stable provider reference. A matching approval
  admits the request. A separate short Dex commit marks the logical start
  immediately before dispatch. Stop can withdraw an approval or a request
  that has yet to reach that boundary.
- Stop ends generation immediately. Once the payment crosses its start
  boundary, the result is saved even when the answer is stopped. The next
  answer waits for that result. Transport errors, timeouts, and ambiguous
  responses retry with the same provider reference. When short retries are
  exhausted, a durable Timer schedules further reconciliation.
- Dex holds the live turn and a transcript high-water mark. The archive
  Step writes an immutable batch to bbolt before advancing the mark.
  A replay checks the same batch. A page reads by sequence and merges
  committed archive entries with the live turn. The model gets a rolling
  summary and at most six recent completed turns plus the active turn.
- Run one Worker/controller per archive file. Preserve the Dex state and
  `transcript.db` together across restarts. The minimal controller assumes a
  trusted local caller. To expose it to employees, place it behind the
  company's identity boundary and authorize each employee-scoped path
  against the authenticated identity.
- Messages are limited to 8 KiB, with at most 128 waiting per employee.
  The model can call up to three tools sequentially per turn.
