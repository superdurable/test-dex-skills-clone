# Hotel room state

Each hotel-code and room-number pair owns one long-lived Dex Flow. A start reserves that identity and saves the original registration details. The PMS Step obtains a registration number with a stable reference, and the next Step atomically saves the visible room and schedules key-card setup. Registration waits only for that first visible room. The key-card call runs without the room lock, and a short locked Step merges its result into the latest room. Provider retries reuse the same reference. Exhausted attempt batches wait on a durable timer and try again.

Staff updates run through a locked RPC and include the revision the device last read. A stale or busy update gets a conflict and can be retried after refreshing. The room snapshot and its revision commit together. The controller exposes a revision-based long poll so a device can fetch the latest snapshot even when several updates happen between requests.

Dex projects each committed whole-room snapshot to PostgreSQL through its Attribute Store. Analysts query `public.room_states`. The Flow owns all changes, including the key-card result.

## Run locally

Use Java 21 or later, Maven, `dexcli`, and a PostgreSQL database. Set `ROOMS_DATABASE_URL` to your PostgreSQL connection string and apply the schema with the database owner. Configure Dex to connect as a writer. The writer needs `SELECT, INSERT, UPDATE` on both tables. Grant analysts `SELECT` on `public.room_states` through a separate read-only role.

```sh
psql "$ROOMS_DATABASE_URL" -v ON_ERROR_STOP=1 -f db/schema.sql
mkdir -p .local/fdg .local/java-tmp
dexcli visualize src/main/java/hotel/rooms/RoomFlow.java --json > .local/fdg/RoomFlow.json
jq -e '.valid == true' .local/fdg/RoomFlow.json
mvn -Dmaven.repo.local=.local/m2 package
```

Start an isolated Dex stack in a terminal. Set `DEX_PORT` and `DEX_WEB_PORT` to free local ports, and set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS` to the writer's PostgreSQL connection string.

```sh
dexcli dev --dex-port "$DEX_PORT" --web-port "$DEX_WEB_PORT" \
  --zd-data-dir "$PWD/.local/zd-state" --server-log-folder "$PWD/.local/zd-logs" \
  --attribute-store-config "$PWD/db/attribute-store.yaml" \
  --flow-rendering-dir "$PWD/.local/fdg" --open=false --connectors-mcp=false
```

Start the controller and Worker in another terminal. `DEX_TEST_SERVICES_URL` must be set to the supplied service base URL. The controller defaults to loopback. Set `ROOM_HTTP_PORT=0` to let the OS assign a free port. The controller prints its listening URL.

```sh
DEX_SERVER_ADDRESS="127.0.0.1:$DEX_PORT" ROOM_HTTP_PORT=0 \
  java --enable-native-access=ALL-UNNAMED -Djava.io.tmpdir="$PWD/.local/java-tmp" \
  -jar target/room-state-1.0.0.jar
```

## Controller

The controller assumes requests arrive from trusted, authenticated callers at an upstream boundary. Hotel codes and room numbers are case-sensitive identifiers of 1–64 ASCII letters, digits, hyphens, or underscores. Allowed statuses are `CLEAN_AND_VACANT`, `OCCUPIED`, `NEEDS_CLEANING`, and `OUT_OF_ORDER`. An empty string is valid for housekeeping notes. `lastCleanedAt` is an ISO-8601 instant or `null` and is normalized to UTC.

Set `ROOM_URL` to the room resource, such as `http://127.0.0.1:<port>/rooms/BER01/101`.

- **Register** with `POST`. A `200` includes the saved registration number. `keyCardSetup` is null until setup is saved. Repeating the original details returns the current room, even after staff edits. Different registration details return `409`. On a pending-registration `503`, repeat the same request.
- **Read** with `GET`. The response includes the current room and its revision. A missing room returns `404`. An in-progress registration returns `409`.
- **Update** with `PUT`. Send all four editable fields in `details` along with the room's current `expectedRevision`. On `409`, refresh and reapply the intended edit against the latest room. The server owns the identity, registration number, key-card result, and revision.
- **Watch** with `GET ?after=<revision>`. After an initial read, send the last displayed revision. A `200` carries a newer snapshot. A `204` means the 25-second wait expired. Reissue the watch with the last displayed revision after either response or a connection interruption.

```sh
curl -sS -X POST -H 'Content-Type: application/json' "$ROOM_URL" \
  -d '{"status":"CLEAN_AND_VACANT","rateClass":"STANDARD","housekeepingNotes":"","lastCleanedAt":null}'
curl -sS "$ROOM_URL"
curl -sS -X PUT -H 'Content-Type: application/json' "$ROOM_URL" \
  -d '{"expectedRevision":1,"details":{"status":"OCCUPIED","rateClass":"STANDARD","housekeepingNotes":"","lastCleanedAt":null}}'
curl -si "$ROOM_URL?after=1"
```

Use the revision returned by the latest read for an actual update. Key-card setup can advance the revision before a device sends its edit.

## SQL

The projection stores one JSONB snapshot per room, with generated columns for common queries. Cast the UTC cleaning instant to `timestamptz` for range queries. Dex sync is asynchronous, and an outage longer than its retry window can leave a row stale until the next room write.

```sql
SELECT hotel_code, room_number, status, rate_class,
       last_cleaned_at::timestamptz, registration_number, key_card_setup, revision
FROM public.room_states
WHERE hotel_code = 'BER01';
```
