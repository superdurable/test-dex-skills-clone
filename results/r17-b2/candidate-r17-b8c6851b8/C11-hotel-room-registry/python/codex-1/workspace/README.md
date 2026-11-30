# Hotel rooms

Each hotel code and room number identifies one long-lived Dex Flow. On registration, Dex retains the original request, asks the PMS for a registration number, and commits the first room snapshot. The controller waits for that commit. A separate Step calls the key-card service and a short locked Step attaches the result to the latest room snapshot. Both services receive stable, operation-specific references. Dex retries provider calls and schedules another round on a durable timer if the retry budget expires.

Edits provide the revision the device read. A locking RPC applies the patch and increments the revision atomically, or returns a conflict that asks the device to refresh and try again. The controller's watch command reads the current snapshot, then waits on Dex for a higher committed revision. Dex asynchronously projects the same room snapshot to PostgreSQL.

## Run

Install with Python 3.11 or newer. The controller uses the released
`dex-python-sdk` and `httpx` packages pinned in the project manifest.
Use a Dex Server compatible with the SDK and with Attribute Store sync.
The application was verified with the server shipped with Dex CLI v1.48.1
and PostgreSQL 17.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
```

Create the projection and Dex fencing tables in an existing PostgreSQL
database before starting the server. The server connection role needs
`SELECT`, `INSERT`, and `UPDATE` on both tables. Give revenue analysts
`SELECT` on `public.room_states`.

```sh
export DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS='postgresql://dex_writer:PASSWORD@HOST/DB'
psql "$ROOMS_ADMIN_DSN" -v ON_ERROR_STOP=1 -f schema.sql
dex-server-zd dev --listen 127.0.0.1:18801 --data-dir .room-dex \
  --attribute-store-config attribute-store.yaml
```

Use a free port and a dedicated state directory. In another terminal,
activate the virtual environment, point `DEX_TEST_SERVICES_URL` at the
provided services, and start the Worker.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
hotel-rooms worker
```

Once the Worker reports readiness, use the same Dex address in another
terminal to run the controller. Each action emits a JSON room snapshot.
The watch command emits one JSON snapshot per line and runs until interrupted.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:18801
hotel-rooms register BER01 101 --status clean_and_vacant --rate-class standard
hotel-rooms get BER01 101
hotel-rooms watch BER01 101
```

Run edits from a separate terminal. Set `REVISION` to the revision from the
device's latest snapshot. The edit supports any combination of status, rate
class, notes, and time last cleaned. Use `--clear-last-cleaned` to clear that
time and `--notes ''` to clear notes.

```sh
hotel-rooms edit BER01 101 --expected-revision "$REVISION" \
  --status occupied --notes 'Extra towels requested'
```

A conflict exits with code 2 and tells the caller to refresh and try again.
If an edit's outcome is unknown, repeat the same arguments with the
`--request-id` shown in the error. This replays the committed response or
attempts the edit against the original revision.

Configure the PostgreSQL store before registering rooms. For an isolated
Dex server without PostgreSQL, `register --without-sql` starts a room
without projection. Dex Attribute Store does not backfill earlier writes.
For a prolonged PostgreSQL outage, track Dex's dropped-entry metric.
When it increases, compare the affected rooms with their Dex snapshots
to identify stale projections. Each subsequent room change projects the
complete latest snapshot. See the
[Dex Attribute Store recovery procedure](https://docs.superdurable.io/reference/server/attribute-store-sync.md#repair-dropped-entry).

```sql
SELECT hotel_code, room_number, status, rate_class,
       room ->> 'housekeeping_notes' AS housekeeping_notes,
       (room ->> 'last_cleaned_at')::timestamptz AS last_cleaned_at,
       room ->> 'registration_number' AS registration_number,
       room -> 'key_cards' AS key_cards,
       (room ->> 'revision')::bigint AS revision
FROM public.room_states;
```

## Assumptions

- Hotel codes and room numbers are case-sensitive strings. Leading zeroes
  in room numbers are significant.
- A duplicate registration compares the original details, even after staff
  edit the room. Cleaning times require a timezone and compare by instant.
  An omitted cleaning time means the last cleaning time is unknown.
- Staff access is controlled by the caller. Front desk and housekeeping use
  the same patch operation. A patch that leaves the room equal to its current
  state keeps the current revision.
- The caller can observe the key-card setup pending as `key_cards: null`.
  Provider calls are retried durably. The key-card call has a 500-second
  HTTP deadline and a 9-minute Dex method and heartbeat timeout.
