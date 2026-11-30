# Travel assistant

One long-lived Dex Flow owns each employee's conversation. It receives messages through a FIFO Channel and pins the chosen model when it starts a turn. A model answer can call a read tool directly. Card operations wait for an explicit decision bound to a saved request ID and its immutable arguments. Dex commits admission before the provider call, and recovery uses the same reference.

Stop targets the active turn ID. It cancels model and read work and invalidates unadmitted card requests. A card request becomes in flight when Dex commits its admission. If Stop arrives during that phase, the turn is marked stopped immediately and the queue resumes after the operation's result is saved.

Dex owns active work and the bounded model context. SQLite owns the completed transcript, which can grow beyond a single Dex run's storage limit. An archive Step writes an immutable turn in one transaction. It then advances Dex's archived watermark so readers see a consistent history and active turn. Archive retries use the same keys and verify an existing turn before reuse.

The controller is a trusted internal Python client and CLI. The caller supplies the authenticated employee's stable identifier.

## Run locally

Use Python 3.11 or newer and the released SDK versions in `requirements.txt`.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_ADDRESS` to your running Dex Server and keep the supplied
`DEX_TEST_SERVICES_URL` in the Worker and controller environments. Use the
same `TRAVEL_DATA_DIR` path for the Worker and controller. Its default is
`.travel` relative to the current directory. Keep the Dex state and the
SQLite archive on persistent storage. This minimal deployment assumes
one host with a local filesystem for the archive.

For a separate local Dex instance, choose two free ports and a fresh state
directory. For example, if ports 18801 and 18802 are free, run in a separate
terminal:

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .travel/dex \
  --connectors-mcp=false --open=false
```

Start the Worker and wait for its registration message:

```sh
export DEX_ADDRESS=127.0.0.1:18801
.venv/bin/python controller.py worker
```

From another terminal with the same environment, use these commands.
Approvals and crashes do not require starting a new conversation.

| Action | Arguments after `.venv/bin/python controller.py` |
| --- | --- |
| Open or resume | `start EMPLOYEE` |
| Send | `send EMPLOYEE "Find me a flight" [--message-id ID]` |
| Reload | `state EMPLOYEE [--limit N] [--before CURSOR]` |
| Read an older page | `history EMPLOYEE --before CURSOR` |
| Approve | `approve EMPLOYEE REQUEST_ID` |
| Deny | `deny EMPLOYEE REQUEST_ID` |
| Stop | `stop EMPLOYEE TURN_ID` |
| Change the next answer's model | `model EMPLOYEE fast` or `model EMPLOYEE careful` |
| Read a live text delta | `stream EMPLOYEE [--cursor TOKEN] [--timeout SECONDS]` |

Use `conversation.pending_approval.request_id` to decide and
`conversation.active.turn_id` to stop. The approval view includes the exact
operation and arguments. The state view returns active and queued messages
alongside the latest history page. History pages are chronological within
each page. Pass `next_before` to fetch the next older page.

For live text, pass the returned `cursor` back into the next read. Apply
deltas by turn, generation, attempt, and character offset. A newer attempt
replaces the draft from the previous attempt for that generation. On a gap,
completion, or reload, refresh `state` for the committed transcript. An
interrupted draft can disappear, while committed entries, stopped markers,
and settled card results remain readable. A tool result's `content` holds
the service response or an error as JSON text.

The same operations are available on the async Python `Controller` in
`controller.py`. Each successful `send` appends in Dex commit order. Clients
that need to preserve a local compose order should await each send before
submitting the next. Reuse a caller-generated message ID when retrying a
send whose outcome is unclear. Dex keeps a rolling window of command IDs.
Card operations additionally use the immutable approval reference at the
provider for all retries, including retries after a lost response.
During an extended ambiguous provider failure, the active operation keeps
reconciling and later messages stay queued.

The default model is `fast`. The model receives the running summary and
a bounded recent window. The Worker compacts the oldest four turns when
the window reaches twelve and keeps eight recent turns. Long context
entries are clipped for model input. The archive preserves the saved
transcript independently of model compaction.

## Validate the Flow source

```sh
mkdir -p .travel/graphs
dexcli visualize travel_flow.py --json --out .travel/graphs/TravelConversation \
  --python .venv/bin/python
```
