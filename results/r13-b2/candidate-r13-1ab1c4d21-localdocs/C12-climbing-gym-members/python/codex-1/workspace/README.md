# Climbing gym registry

One long-lived Dex Gym Flow owns one gym's directory and check-in log. A gym
joining starts the Flow. A gym leaving requests graceful completion and waits
for the terminal result. The controller admits directory and log operations
only on an active run. Dex retains closed runs according to its retention policy.

Each canonical card number selects one member AttributeMap instance. Registration
and edits hold that instance's lock while reading and writing it. Edits change
only the supplied fields, so a desk can retry a lock conflict without repeating
a stale copy of the rest of the record.

Check-ins hold a separate log lock while appending. The Flow keeps one writable
chunk and seals completed chunks into an AttributeMap. A page cursor contains
a run ID and a fixed last sequence number. Each page is assembled from at
most two chunks, even if new check-ins arrive while staff browse.

## Run locally

Use Python 3.11 or later and a Dex Server with SDK protocol 7 support. The
worker and controller use the released `dex-python-sdk` package.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
mkdir -p .local/definitions
dexcli visualize gym_flow.py --json --python .venv/bin/python --out .local/definitions/Gym
```

Start an isolated Dex instance in its own terminal. Use a fresh state directory
for a fresh instance and substitute free ports if the example ports are taken.

```sh
dexcli dev --open=false --connectors-mcp=false --dex-port 18901 --web-port 18902 \
  --zd-data-dir "$PWD/.local/gym-dev-state" --server-log-folder "$PWD/.local/gym-dev-logs" \
  --zd-config dex-dev.yaml --flow-rendering-dir .local/definitions
```

Start the pull worker in a second terminal. Wait for `Gym worker ready`.

```sh
.venv/bin/python controller.py --address 127.0.0.1:18901 worker
```

Run these commands in a third terminal. Results are JSON.

```sh
gym() { .venv/bin/python controller.py --address 127.0.0.1:18901 "$@"; }

gym join north
gym status north
gym register north ' abc-12345 ' --name 'Alex Lee' --tier standard \
  --waiver-date 2026-09-01 --no-belay-certified
gym lookup north ABC-12345
gym update north 'abc-12345' --belay-certified
gym check-in north ABC-12345 --request-id desk1-scan001
gym log north
gym leave north
gym status north
```

To reread a page, pass its `page_token` to `gym log north --page-token TOKEN`.
Use `next_page_token` to move back in the same view. A fresh request without a
token starts at the latest check-in. Reuse a check-in request ID only to
replay the same scan, while the ID remains in Dex's bounded deduplication
window. The CLI exits with status 75 for a lock conflict. Retry the same
registration or edit after a brief wait.

## Data and capacity

- Card identity ignores letter case and all whitespace. Card numbers are
  required and stored in uppercase. Registration requires all member fields,
  including a waiver date in YYYY-MM-DD format. Tier is free text.
- Check-ins require a registered card. The worker assigns the timestamp in UTC.
  Entries with equal timestamps are ordered by append order.
- Each gym enrollment uses a unique gym ID. Departure closes the whole
  enrollment. Dex retains closed runs for its configured retention period.
- Use `dex-dev.yaml` when starting Dex. It sets the per-run active-state budget
  to 4 GiB, which allows the 300,000-member directory and millions of retained
  check-ins to coexist. Storage grows with the log. Lookups and writes load one
  member at a time. Each log read can load two numbered chunks and the current
  chunk so it can handle a rollover occurring before the read. The active-state
  setting applies to newly started runs.
- Run member mutations through `GymController`, which supplies the per-card
  locks at invocation. The FDG static check warns about these two RPCs because
  their locks are selected at runtime.
