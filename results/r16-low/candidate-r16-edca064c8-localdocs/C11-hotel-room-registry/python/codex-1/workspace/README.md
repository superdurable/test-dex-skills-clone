# Hotel room state

One long-lived Dex Flow owns each room, identified by the exact hotel code and
room number. Starting the Flow claims the identity and saves the original
registration details for duplicate detection. A PMS Step gets the registration
number. The next Step commits the first room snapshot and starts key-card
setup, so the controller can return the room at that commit.

The key-card Step calls the provider without holding the room lock. A separate
Step takes the same lock as staff edits and merges the result into the latest
room snapshot. Provider retries use the same references. If key-card retries
are exhausted, a durable delayed Step requeues setup while the room remains
available for edits.

Staff changes include the revision they saw. Busy and stale changes report a
conflict and can be retried after a fresh read. Every successful change to the
room advances its revision in the same commit as the snapshot. The watch
command waits for a higher revision and then reads the latest snapshot.

Dex Attribute Store sync sends the entire snapshot to PostgreSQL as one JSONB
value. SQL can read it directly or use the generated identity and reporting
columns. The Flow is the source of truth for every application action.

## Run locally

Use Python 3.11 or later, a compatible Dex CLI and Server, and a PostgreSQL
database. Install the controller from this directory with `python -m pip install .`.
The Worker reads `DEX_TEST_SERVICES_URL` at startup.

Apply the schema once to an empty database. Give Dex's database role
`SELECT, INSERT, UPDATE` on both tables and give analyst roles `SELECT` on
`public.room_states`. Use the database owner's connection for the schema and
Dex's role for `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS`.

```sh
psql "$ROOM_SCHEMA_DSN" -v ON_ERROR_STOP=1 -f schema.sql

# Choose free local ports and a state directory for this application.
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .local-dex-state \
  --attribute-store-config attribute-store.yaml --connectors-mcp=false --open=false
```

In another terminal, with the provider base URL exported, start the Worker.
Wait for its ready message before registering rooms.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
hotel-rooms --cache .dex-blob-cache/worker worker
```

In each controller terminal, set `DEX_SERVER_ADDRESS` to the same address.
Each command takes the hotel code and room number as strings. `watch` writes one
JSON object per line and runs until interrupted.

```sh
hotel-rooms register SEA01 0402 --status clean_and_vacant --rate-class standard
hotel-rooms get SEA01 0402
hotel-rooms watch SEA01 0402

# Use the revision from the most recent get or watch output.
hotel-rooms edit SEA01 0402 --revision 2 --status occupied
hotel-rooms edit SEA01 0402 --revision 3 --housekeeping-notes "Extra towels" \
  --last-cleaned-at 2026-11-29T16:40:00Z
```

An edit can change the status, rate class, notes, or last-cleaned timestamp,
individually or together. `--clear-last-cleaned` clears that timestamp. A
conflict exits with status 3. Reload the room and retry the intended change
against its new revision. For an edit with an unknown outcome, send the same
revision and patch with the same `--request-id` printed by the controller.

## Revenue queries

```sql
SELECT hotel_code, room_number, status, rate_class, registration_number,
       (room_state ->> 'last_cleaned_at')::timestamptz AS last_cleaned_at,
       room_state -> 'key_cards' AS key_cards
FROM public.room_states
WHERE hotel_code = 'SEA01';
```

Dex queues projection writes separately from room commits. If Dex drops an
entry after exhausting the store retry policy, `hotel-rooms sync SEA01 0402`
requeues the current snapshot through the Flow. The command returns when Dex
accepts the rewrite. SQL visibility follows asynchronously.

## Assumptions

- Hotel codes and room numbers are case-sensitive strings. Leading zeroes in
  room numbers are significant.
- A room can have an unknown last-cleaned time. Timestamps require an explicit
  offset and are normalized to UTC, so equivalent timestamps count as the same
  registration detail.
- Duplicate registration compares the original details, even after staff
  edits, and returns the current room.
- The minimal controller uses trusted local Dex access. The caller supplies
  manager, staff, and analyst access controls in its deployment.
