# Hotel room state

Each hotel code and room number identifies a long-lived Dex Room Flow. The
Flow stores the original registration details separately from the editable
room state. The registration Step obtains the PMS number, commits the room
and starts the key-card Step. The API returns the room once that first
commit is visible. A short locked Step applies the key-card result after
the external call returns. Stable per-room references make both external
operations safe to repeat.

Room edits use a locked RPC and an expected revision. The API tells a
caller with a stale revision to reload and retry. Reads and change waits
use committed Dex Attributes. Dex Attribute Store sync projects those
Attributes asynchronously into PostgreSQL.

## Run locally

Use Node.js 22 or 24, a compatible `dexcli`, and a PostgreSQL database.
Install and build with `npm ci` and `npm run build`. Run `npm run check`
to also validate the Dex Flow graph.

Apply the schema as the database owner. Give the Dex server's database
role `SELECT`, `INSERT`, and `UPDATE` on both tables. Give the analyst
role `SELECT` on `public.room_states` only.

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f postgres/schema.sql
export DEX_ZD_ATTRIBUTE_STORE_DSN_ROOM_STATES="$DATABASE_URL"
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .dex/server \
  --attribute-store-config postgres/attribute-store.yaml --connectors-mcp=false --open=false
```

With Dex running, start the controller and its Worker in another terminal.
Set `DEX_TEST_SERVICES_URL` to the supplied services base URL from
[SERVICES.md](SERVICES.md).

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 DEX_ROOM_ATTRIBUTE_STORE=room_states PORT=3000 npm start
```

Select free ports on your machine. The controller binds to `127.0.0.1` by
default. It assumes the calling system handles authentication and staff
permissions. `HOST`, `PORT`, and `DEX_BLOB_CACHE_DIR` override the bind
address, port, and cache directory. Setting `DEX_ROOM_ATTRIBUTE_STORE`
enables sync for newly registered rooms on a server configured with that
store. Use the setting from the first registration when running with
PostgreSQL. Dex does not backfill existing rooms when a store is added.

## Controller API

Register a room as a manager. The response includes its current state,
registration number, key-card fields, and revision. The response waits
for the room record to commit. If the PMS is temporarily unavailable and
the request reaches its 20-second wait budget, the controller returns
`503` and the room Flow continues trying. Submit the same registration to
retrieve the room once available.

```sh
curl -fsS -X POST http://127.0.0.1:3000/rooms \
  -H 'Content-Type: application/json' \
  -d '{"hotelCode":"BER01","roomNumber":"0101","status":"clean_and_vacant","rateClass":"standard","housekeepingNotes":"","lastCleanedAt":null}'
```

IDs are case-sensitive strings so leading zeroes are significant. Encode
each ID as one URL path segment. Use UTC ISO timestamps with up to
millisecond precision, or `null` when the last cleaning time is unknown.
The controller normalizes timestamps to milliseconds before comparing
registration details. Duplicate registration compares the original details
and returns the latest snapshot. Different registration details return
`409`. The four status values are `clean_and_vacant`, `occupied`,
`needs_cleaning`, and `out_of_order`.

Read the room, then edit any subset of `status`, `rateClass`,
`housekeepingNotes`, and `lastCleanedAt`. Use the revision from your read
in place of the example revision. If the edit returns `409`, reload the
room and reapply the intended change using the new revision.

```sh
curl -fsS http://127.0.0.1:3000/rooms/BER01/0101
curl -fsS -X PATCH http://127.0.0.1:3000/rooms/BER01/0101 \
  -H 'Content-Type: application/json' \
  -d '{"expectedRevision":1,"changes":{"status":"needs_cleaning","housekeepingNotes":"Replace towels"}}'
```

For live refresh, start with a regular GET and long-poll with
`GET /rooms/BER01/0101?after=<revision>`. A newer committed snapshot returns
immediately as `200`. A `204` means the wait reached 25 seconds with no
newer revision. After a snapshot, use its revision for the next wait.
After a timeout or a transient connection failure, reconnect with the
last revision displayed.

Analysts can query the latest projected rows by hotel or across the chain.

```sql
SELECT hotel_code, room_number, status, rate_class, last_cleaned_at::timestamptz,
       registration_number, key_card_status, revision
FROM public.room_states
ORDER BY hotel_code, room_number;
```

The projection can lag the room. If a PostgreSQL outage exceeds the Dex
sync retry budget, Dex can drop a pending projection. To refresh an
affected row, read the room and submit a revision-checked patch with a
current editable value. This commits a fresh complete snapshot for sync.
