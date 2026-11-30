# Hotel room controller

Each hotel code and room number identifies one long-lived Dex Flow. The Flow
retains the original registration details for duplicate detection. Registration
gets a PMS number and commits the first room revision and the key-card Step
together. The key-card Step commits its provider result separately, then a
short locked Step merges it into the latest room record. Provider references
derive from room identity and stay stable across retries. The provider Steps
retry with backoff and rearm on a durable timer if a retry window runs out.

Staff submit a patch with the revision they read. A Dex lock serializes writes,
and a stale revision or lock conflict tells the caller to reload and try again.
Every change commits the record and its revision together. The watch command
waits for a revision greater than the one it displayed, then reads the latest
record. A change between the read and the next wait can satisfy that wait
immediately.

Dex Attribute Store sync projects the complete record into PostgreSQL in the
background. The controller reads and writes through Dex. SQL is for reporting.

Assumptions. Hotel codes and room numbers are case-sensitive strings. Duplicate
registration compares the original details, including after a staff edit.
Timestamps represent instants and are normalized to UTC. An unset cleaning
timestamp is allowed. The controller is a trusted local CLI and Python API.

## Run

Install the released SDK and HTTP client. Use Python 3.11 or later.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Create the reporting tables in PostgreSQL and configure the Dex server before
registering rooms. Set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS` to the DSN for the
Dex writer role. The role needs `USAGE` on schema `public` and `SELECT`,
`INSERT`, and `UPDATE` on both tables. Give analysts `USAGE` on the schema
and `SELECT` on `public.room_states`.

```sh
psql "$ROOM_SCHEMA_OWNER_DSN" -v ON_ERROR_STOP=1 -f schema.sql
mkdir -p .dex-room
dexcli dev --dex-port 8811 --web-port 8812 --zd-data-dir .dex-room/state \
  --attribute-store-config attribute-store.yaml --open=false --connectors-mcp=false &
dex_pid=$!
printf 'dexcli %s\n' "$dex_pid" >> .dex-room/pids.log
```

Choose unused ports for your instance. After Dex is ready, start the Worker in
the same environment as `DEX_TEST_SERVICES_URL`, which comes from the service
provider. Client commands use `DEX_SERVER_ADDRESS` or the global `--server`
option to select Dex.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8811
.venv/bin/python controller.py worker &
worker_pid=$!
printf 'worker %s\n' "$worker_pid" >> .dex-room/pids.log
```

Wait for `Room worker ready`. The CLI prints a JSON room record for each
successful command. Run `watch` in another terminal to print the initial
record and subsequent revisions as JSON lines.

```sh
.venv/bin/python controller.py register BER01 0101 \
  --status clean_and_vacant --rate-class standard \
  --housekeeping-notes 'Windows checked' --last-cleaned-at 2026-11-27T10:00:00Z
.venv/bin/python controller.py get BER01 0101
.venv/bin/python controller.py watch BER01 0101
.venv/bin/python controller.py update BER01 0101 --revision 2 --status occupied
```

Use the revision from your last read in place of `2`. After a conflict, reload
and submit the intended change against the new revision. An update can
set any combination of the four editable fields. Use
`--clear-last-cleaned-at` to clear that timestamp. For an update whose response
was lost, reuse the same `--request-id` with the same payload to let Dex replay
the result within its request history window.

Registration returns after the first durable room revision. If the PMS is
unavailable past the CLI deadline, repeat registration with the same details
to check the result. A null `key_card_setup` indicates pending setup. The
watch command also emits revisions produced by key-card setup.

```sql
SELECT hotel_code, room_number, status, rate_class, housekeeping_notes,
       last_cleaned_at::timestamptz, registration_number, key_card_setup, revision
FROM public.room_states
ORDER BY hotel_code, room_number;
```

For a local Dex server without an Attribute Store, add the global
`--no-projection` flag before `register`. Rooms created in that mode have no
SQL projection. Set up the store before the first registration when SQL is
required. Dex retries failed projection writes within the store’s retry window.
The complete record and revision remain available through `get`.

To check the Flow Definition Graph, run
`dexcli visualize room_flow.py --json --out .dex-room/HotelRoom`.
To shut down an instance you started, send SIGTERM to its recorded Worker
and dexcli PIDs using `kill -TERM "$worker_pid" "$dex_pid"`.
