# Hotel room records

Each hotel code and room number identifies one long-lived Dex RoomFlow. Dex saves
the original registration details at start to adjudicate duplicate requests, even
after staff edit the room. The first Step gets a PMS number and commits the room.
That commit releases the registration caller and schedules key-card setup.
The provider call runs without a room lock. A separate Step takes the same lock
as staff edits and merges the key-card result into the current room. Both provider
calls use stable, room-specific references. Exhausted provider retry batches enter
a durable cooldown before trying the same effect again.

Staff supply the revision they read. An update checks it under the room lock and
commits the changed room and its next revision together. A display long-polls Dex
for a greater revision, then reads the latest committed room. Dex Attribute Store
sync projects snapshots to PostgreSQL for SQL readers.

## Build and run

Use Java 21 or newer, Maven, and Dex. The build uses the released
`io.superdurable:dex-sdk:1.45.2` package.

```sh
mvn -B package
# With dexcli and jq installed, check the Flow definition and build the JAR.
./check.sh
```

Apply [db/schema.sql](db/schema.sql) once to the PostgreSQL database as the
table owner. Grant the Dex database login `USAGE` on the schema and
`SELECT, INSERT, UPDATE` on both new tables. Grant the analytics role
`USAGE` on the schema and `SELECT` on `public.room_states`. Run the
controller on a trusted network. Authentication and staff-role assignment
are assumed to be handled by the caller or its gateway.

For example, from the project directory, start a local Dex instance with the
projection enabled. Use free ports and an unused state directory. Keep this
terminal open and stop only the instance you launched.

```sh
export DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS='postgresql://dex_writer:password@db.example/rooms'
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .dex-dev \
  --connectors-mcp=false --open=false \
  --attribute-store-config db/attribute-store.yaml
```

With `DEX_TEST_SERVICES_URL` set to the supplied URL, start the controller and
its Worker together in another terminal.

```sh
DEX_ADDRESS=127.0.0.1:18801 ROOM_PORT=18080 \
  java --enable-native-access=ALL-UNNAMED -jar target/room-records-1.0.0.jar
```

The controller binds to loopback by default. `ROOM_BIND` sets the bind address
and `DEX_ROOM_CACHE` sets the Worker cache directory. For an isolated
provider-only smoke test against Dex without PostgreSQL, start the controller
with `ROOM_ATTRIBUTE_STORE=off`. Rooms created in that mode have no store
configured. Use the default `rooms` mode for the SQL projection.

## Controller

Requests and nonempty responses use JSON. Room identifiers are case-sensitive,
and room numbers are strings so they retain leading zeros. Registration compares
the original request fields, while a duplicate returns the current record.
Registration accepts a null or omitted cleaning timestamp until cleaning is
recorded. Status values are `CLEAN_AND_VACANT`, `OCCUPIED`,
`NEEDS_CLEANING`, and `OUT_OF_ORDER`.

```sh
url='http://127.0.0.1:18080'
room='hotelCode=BER01&roomNumber=0101'

curl -sS -X POST "$url/rooms" -H 'Content-Type: application/json' -d '{
  "hotelCode":"BER01", "roomNumber":"0101", "status":"CLEAN_AND_VACANT",
  "rateClass":"standard", "housekeepingNotes":"", "lastCleanedAt":null
}'

curl -sS "$url/rooms?$room"

# Replace 1 with the revision returned by the latest read.
curl -sS -X PATCH "$url/rooms?$room" -H 'Content-Type: application/json' -d '{
  "expectedRevision":1, "status":"CLEAN_AND_VACANT",
  "housekeepingNotes":"Checked minibar",
  "lastCleanedAt":{"value":"2026-11-27T19:10:00Z"}
}'

curl -sS "$url/rooms/changes?$room&after=1"
```

- **Register.** HTTP 201 returns the saved room and PMS number for a new room.
  HTTP 200 returns the existing room for the same registration details.
  HTTP 409 rejects different details. If the registration wait expires,
  HTTP 503 tells the caller to retry with the same request. Key-card setup is
  pending while `keyCardSetup` is null.
- **Edit.** A patch can set any combination of status, rate class, notes, and
  cleaning time. Omit fields to leave them as they are. Use an empty string
  to clear notes or `"lastCleanedAt":{"value":null}` to clear the time.
  HTTP 200 returns the committed record. On HTTP 409, read or use the current
  record, review the change, and retry with the current revision.
- **Watch.** Start with a read, then call `/rooms/changes` with the last
  displayed revision in `after`. Apply the returned room and use its
  revision on the next call. HTTP 204 ends a 25-second wait without a change.
  Reissue the wait with the same revision after a 204 or a transient
  disconnect. A newer committed revision satisfies a new wait immediately.

## Analyst queries

```sql
SELECT hotel_code, room_number, status, rate_class, housekeeping_notes,
       last_cleaned_at::timestamptz AS last_cleaned_at, key_card_setup, revision
FROM public.room_states
WHERE hotel_code = 'BER01'
ORDER BY room_number;
```

Dex syncs one room snapshot per Flow ID. The table exposes both the JSON
snapshot and generated query columns. During a database outage, Dex retains
pending writes within its configured sync retry window. If Dex reports a
dropped sync, compare the row against the controller read and re-submit a
patch with the current revision and the already-current value of one field.
This republishes the snapshot through the room Flow.
