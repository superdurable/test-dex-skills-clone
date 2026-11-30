# Travel assistant

Each employee has one open Dex Flow. Dex owns the FIFO inbox, selected model,
active turn, exact approval request, and recent transcript. Short locked
transitions serialize employee actions and commits. Long provider calls run
in unlocked Steps. An approval admits one immutable card operation and starts
its Step in the same commit. Every attempt sends the same reference.

Stop targets a turn ID. It cancels model generation and read-only tool work.
If it races a card operation, the admission commit is the cutoff. Stop ends
the answer immediately and the admitted operation settles before the inbox
advances. Its result is written to the transcript even after Stop.
Model selection is captured when an inbox message starts.

Between answers the Flow compacts older complete turns. A Step summarizes the
prefix and copies its immutable records into SQLite before Dex trims the hot
transcript. Repeating the copy is safe. The Dex archive watermark controls what
readers can see, and a keyset cursor pages across both stores without gaps.

## Run

Install the project in a Python 3.11+ environment with `python -m pip install .`.
Run against a Dex Server, such as a local `dexcli dev` instance.

```sh
export DEX_ADDRESS=127.0.0.1:8801
# Set DEX_TEST_SERVICES_URL to the provided services URL.
travel-assistant worker
```

In another shell with the same `DEX_ADDRESS`:

```sh
travel-assistant start employee-42
travel-assistant send employee-42 "Search flights from SFO to JFK"
travel-assistant state employee-42
travel-assistant model employee-42 careful
travel-assistant send employee-42 "Book a flight"
travel-assistant state employee-42
travel-assistant approve employee-42 <request-id>
travel-assistant decline employee-42 <request-id>
travel-assistant stop employee-42 <turn-id>
travel-assistant history employee-42 --limit 20
travel-assistant history employee-42 --limit 20 --before <next-before>
travel-assistant live employee-42
travel-assistant live employee-42 --after <after>
```

Commands return JSON. Use the ID from `state.approval.request_id` to decide
the exact tool and arguments displayed there, and the ID from
`state.active_turn.id` to Stop that answer. An approval can be decided once.
The Python `Controller` exposes the same operations through async methods.
Run the controller behind the application's employee authentication
boundary and give it the authenticated employee's stable ID. The CLI
assumes a trusted operator and takes the employee ID as an argument.

## Reload and live output

Read `state` to restore the queue and pending approval. Read the first history
page with `--before <history_through + 1>` to match that state snapshot.
History is newest first. Pass `next_before` as the exclusive cursor until it
is null. New messages can arrive while you page.

`live` returns one event and an opaque `after` cursor per call. Pass that cursor
on the next call. A long-poll timeout returns `event: null`. Filter by the
active turn ID, replace the draft on a `reset`, and append `delta` events for
that generation at their offsets. The Stream is best effort. On completion,
Stop, or a gap, refresh saved state and history. A stopped draft is ephemeral.
The saved transcript includes a Stop marker and any settled card result.

## Operating assumptions

- Concurrent message submissions are ordered by Dex acceptance. Await each
  send if a single client needs to guarantee its local send order. The inbox
  holds up to 128 waiting messages. A new message may contain up to 8,000
  characters.
- Switches apply when the next message is taken from the inbox. The active
  turn uses its captured model through approval, tool execution, and reply.
- Approval is the atomic admission point for a card operation. An admitted
  operation settles even if Stop arrives before the Worker begins the HTTP
  call. If the provider still cannot confirm the result after retries, the
  transcript records an unknown outcome and its reference.
- Each mutation accepts `--request-id` for redelivery within Dex's recent
  request window. Reuse it only for the same logical action and payload.
  Card operation safety is independent of this window.
- Keep the Worker data directory on persistent local storage and reuse it
  when replacing the Worker. The default is `.travel-data`, configurable via
  `TRAVEL_DATA_DIR` or `--data-dir`. Every Worker for this application and
  Dex Server must use the same archive. Preserve both Dex state and
  `transcript.sqlite3` when backing up the conversation. Older model context
  is summarized and long recent entries may be excerpted for the model.
  Saved history retains their complete recorded text.

## Source check

```sh
mkdir -p .travel-data && dexcli visualize travel_assistant/process.py --json --python "$(command -v python)" --out .travel-data/TravelConversation && python -m compileall -q travel_assistant && python -m pip wheel --no-deps --wheel-dir .travel-data .
```
