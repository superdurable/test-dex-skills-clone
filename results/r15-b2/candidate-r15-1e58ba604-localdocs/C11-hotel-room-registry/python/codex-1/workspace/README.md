# Hotel rooms

Each room has a long-lived `RoomFlow` keyed by hotel code and room number. Its
immutable start details identify duplicate registrations, even after staff edit
the room. Dex admits one start. The PMS Step uses a stable room reference and
commits the PMS number and first room revision before starting the key-card
Step. That Step uses a separate stable reference and a nine-minute attempt and
heartbeat timeout. A short follow-up Step locks the revision and merges the
result into the latest state. Provider failures retry within Dex and then
wait on a durable timer before starting another retry cycle.

Staff send patches with the revision they read. A locked RPC rejects stale
revisions and simultaneous lock contention with a retry message. Every change
commits the new revision with the data. A watcher uses a Dex Attribute-match wait
for a revision greater than the one displayed, then reads the current snapshot.
This works even if a change commits before the wait starts.

Dex projects room Attributes to PostgreSQL asynchronously. The workflow always
reads its own Attributes. The SQL row contains the current room state, including
the revision and key-card result.

## Run locally

Use Python 3.11 or later, a `dexcli` with Attribute Store support, and a
PostgreSQL database you control. Install the released Python SDK and HTTP client.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOM_STATES` to a PostgreSQL connection URI.
Apply the schema to that database using its schema owner.

```sh
psql "$DEX_ZD_ATTRIBUTE_STORE_DSN_ROOM_STATES" -v ON_ERROR_STOP=1 -f sql/schema.sql
```

If Dex connects as a separate role, grant it `USAGE` on the schema and
`SELECT, INSERT, UPDATE` on both tables. Give the analysts' role `USAGE` on the
schema and `SELECT` on `public.room_states`.

Choose two free ports and use a fresh state directory for each independent
local server. The numbers below are examples.

```sh
mkdir -p .run/local
dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-data-dir "$PWD/.run/local/dex-state" \
  --server-log-folder "$PWD/.run/local/logs" \
  --attribute-store-config attribute-store.yaml --connectors-mcp=false --open=false &
echo "$!" > .run/local/dex.pid
```

Wait for Dex to report that the development environment is ready. Set
`DEX_TEST_SERVICES_URL` to the provided base URL if it is absent. Use the same
`DEX_SERVER_ADDRESS` in the worker and controller sessions.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
.venv/bin/python controller.py worker > .run/local/worker.log 2>&1 &
echo "$!" > .run/local/worker.pid
```

Wait for `Room worker ready` in the worker log. The CLI reads and writes JSON
room snapshots. The `watch` command emits the current snapshot followed by
newer ones. Stop the watch with Ctrl+C.

```sh
.venv/bin/python controller.py register BER01 0101 \
  --status clean_vacant --rate-class standard
.venv/bin/python controller.py get BER01 0101
.venv/bin/python controller.py watch BER01 0101
```

From another terminal, use the revision from the current snapshot in place of
`REV`. Each update can change any combination of the four editable fields.
After a conflict (exit code 3), read the room again and retry with its current
revision. A supplied `--request-id` can be reused after an unconfirmed response
for the exact same update.

```sh
.venv/bin/python controller.py update BER01 0101 --revision REV --status occupied

.venv/bin/python controller.py update BER01 0101 --revision REV \
  --status clean_vacant --rate-class suite --notes "Ready" \
  --last-cleaned 2026-11-28T18:30:00Z
```

The projection is enabled when a room is created. For an isolated workflow-only
run on a Dex server without an Attribute Store, set
`DEX_ROOM_ATTRIBUTE_STORE=off` before registering any rooms. Use a separate
Dex state directory for such runs.

To stop the worker and Dex server started above, use their recorded PIDs.

```sh
kill -TERM "$(cat .run/local/worker.pid)"
kill -TERM "$(cat .run/local/dex.pid)"
```

## SQL and repair

```sql
SELECT hotel_code, room_number, status, rate_class, housekeeping_notes,
       last_cleaned_at, registration_number, key_card_setup, revision
FROM public.room_states
WHERE status = 'clean_vacant';
```

If a database outage outlasts Dex's projection retry window, Dex logs the
affected Flow. After PostgreSQL is reachable, republish the room's current
Attributes from Dex with `controller.py refresh-projection HOTEL ROOM`.
This keeps the current room revision.

## Assumptions

- Hotel codes and room numbers are case-sensitive strings. Leading zeroes are
  significant. The original submitted details decide whether a registration
  matches. Timestamp values compare as instants, and a room may have no recorded
  cleaning time yet.
- Callers supply their current revision and handle retry messages. A no-op edit
  leaves the revision unchanged.
- The deployment supplies staff authorization. The controller runs with
  trusted access to Dex. The same update command serves front-desk staff and
  housekeepers.
