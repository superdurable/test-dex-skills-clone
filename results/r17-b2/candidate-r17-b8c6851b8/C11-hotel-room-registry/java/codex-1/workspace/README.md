# Hotel room state

Each hotel code and room number owns one long-lived Dex Flow. Start saves the original registration request for duplicate detection. A Step obtains the PMS number, and a short follow-up Step commits the room at revision 1. The controller waits for that commit. Key-card setup then runs without the room lock and commits its result in a separate Step. Both providers deduplicate retries using stable references derived from room identity.

Staff changes take the same revision lock as key-card result commits. Each edit supplies the revision staff saw, so a stale edit gets a conflict and can be reapplied to the new state. Every room commit advances the revision, and the controller can wait for a revision greater than the one a screen has displayed. Dex Attribute Store sync projects room Attributes to PostgreSQL in the background.

## Run

Use JDK 17, Maven, and a compatible Dex Server. This project pins the released Java SDK `io.superdurable:dex-sdk:1.45.2` from Maven Central. It was built with JDK 17 and verified with `dexcli` 1.48.1.

```sh
mvn package
```

For PostgreSQL-backed operation, apply the schema as its owner, then configure the Dex Server before registering rooms.

```sh
psql "$ROOM_DATABASE_URL" -v ON_ERROR_STOP=1 -f postgres/schema.sql
export DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS="$ROOM_DATABASE_URL"
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir ./target/room-dex \
  --attribute-store-config postgres/attribute-store.yaml --connectors-mcp=false --open=false
```

Use free ports and keep the Dex state directory on durable storage. The Dex database account needs `SELECT, INSERT, UPDATE` on both tables. Give analysts `SELECT` on `public.room_states`. The Java process connects to Dex and the task services. Dex connects to PostgreSQL and owns writes to the projection.

In another terminal, with the provided `DEX_TEST_SERVICES_URL` in the environment:

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 DEX_ROOM_ATTRIBUTE_STORE=rooms ROOM_HTTP_PORT=8080 \
  java -jar target/hotel-rooms-1.0.0.jar
```

The controller defaults to `127.0.0.1:8080`, Dex at `127.0.0.1:8801`, and a cache at `./room-worker-cache`. Configure these with `ROOM_HTTP_BIND`, `ROOM_HTTP_PORT`, `DEX_SERVER_ADDRESS`, and `ROOM_BLOB_CACHE`. Leave `DEX_ROOM_ATTRIBUTE_STORE` unset if running against a Dex instance without PostgreSQL. Set it before creating rooms that need to project, since the store is selected at Flow start and enabling it later does not backfill earlier state. The controller is a minimal loopback API. An authenticated application or gateway can enforce hotel permissions for staff access.

## Controller

Supply JSON for writes. Room IDs are case-sensitive strings of up to 64 letters, digits, underscores, or hyphens. Keeping room numbers as strings preserves leading zeros. Use one of `CLEAN_AND_VACANT`, `OCCUPIED`, `NEEDS_CLEANING`, or `OUT_OF_ORDER`. Notes default to the empty string and cleaning time can start unknown. Timestamps are normalized to UTC before comparing original registration details.

```sh
curl -sS -X POST http://127.0.0.1:8080/rooms \
  -H 'Content-Type: application/json' \
  -d '{"hotelCode":"BER01","roomNumber":"101","status":"CLEAN_AND_VACANT","rateClass":"STANDARD","housekeepingNotes":"","lastCleanedAt":"2026-11-29T10:30:00Z"}'

curl -sS http://127.0.0.1:8080/rooms/BER01/101

curl -sS -X PATCH http://127.0.0.1:8080/rooms/BER01/101 \
  -H 'Content-Type: application/json' \
  -d '{"expectedRevision":1,"status":"OCCUPIED","housekeepingNotes":"Extra towels requested"}'

curl -i 'http://127.0.0.1:8080/rooms/BER01/101?after=2'
```

- **Register** returns `200` with the saved room and its PMS number. A matching repeat returns the current room even after staff edits and key-card setup. A repeat with different original details returns `409`. If registration is still pending after the request's 20-second wait, retry the same request on `503`. The key-card result is `null` while provisioning is underway.
- **Read** returns a committed room snapshot and revision. **Watch** starts with a read, then requests `?after=<displayed revision>` in a loop. A watch returns the latest committed snapshot immediately when the revision advances, or `204` when its 25-second wait expires. Reconnect using the last displayed revision after a timeout or a transport error. Each new watch first checks current state, so changes between requests are visible.
- **Edit** submits any combination of the four mutable fields and the revision from the last read. Use an empty string to clear notes or `"lastCleanedAt":null` to clear the cleaning time. Success returns the revision of that commit. On `409`, refresh the room and reapply the intended change. After an ambiguous network or service error, check the room before reapplying.

## SQL

```sql
SELECT hotel_code, room_number, status, rate_class, housekeeping_notes,
       last_cleaned_at::timestamptz AS last_cleaned_at,
       registration_number, key_card_setup ->> 'setupId' AS key_card_setup_id, revision
FROM room_states
ORDER BY hotel_code, room_number;
```

The room's authoritative state is in Dex. The table carries one latest-state row per room, with UTC cleaning times stored as ISO-8601 text and key-card results as JSONB. Dex retries projection failures for up to 24 hours, independently of room requests.
