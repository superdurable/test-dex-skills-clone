# Hotel rooms

Each hotel code and room number identifies one long-lived Dex Flow. The Flow keeps the original registration details for duplicate detection and stores the current room record separately.

1. Registration reserves the room's identity and original details in a single Dex start. A durable Step requests a PMS number with a stable reference. A second Step saves the room at revision 1 and schedules key-card setup in the same commit. The controller waits for the first revision and reads the committed room.
2. Key-card setup uses a stable reference and runs without a room lock. A short locked Step merges the result into the latest room and increments its revision. Provider calls retry with the same reference. Exhausted attempts back off on a durable timer and resume.
3. Staff edit any subset of the room's mutable fields through a locked RPC. The RPC compares the caller's displayed revision with the current revision before writing. Room state and the revision used by watchers commit together.
4. Clients wait for a revision greater than the one they displayed, then read the latest committed room. Dex Attribute Store sync sends the complete latest room to PostgreSQL asynchronously. The Flow stays authoritative.

## Build and run

Requires JDK 21+, Maven, a Dex server with Attribute Store support, and PostgreSQL. The Maven build pins the released Java SDK and packages the controller and Worker into one runnable JAR.

```sh
mkdir -p .work/jvm
mvn -Dmaven.repo.local="$PWD/.work/m2" clean package
```

Create the tables in your PostgreSQL database before starting Dex. Set `DATABASE_ADMIN_URL` to a connection string with schema creation access. Set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS` to the PostgreSQL connection string for the Dex writer. If you use separate database roles, grant that writer `SELECT, INSERT, UPDATE` on `public.room_states` and `public.dexzd_attribute_sync_fencing` and grant analysts `SELECT` on `public.room_states`. The Java service needs no database credentials.

```sh
psql "$DATABASE_ADMIN_URL" -v ON_ERROR_STOP=1 -f db/schema.sql

# In a terminal, using free ports and a state directory dedicated to this app.
dexcli dev --dex-port 18801 --web-port 18802 --open=false --connectors-mcp=false \
  --zd-data-dir "$PWD/.work/dex-state" --server-log-folder "$PWD/.work/dex-logs" \
  --attribute-store-config db/attribute-store.yaml
```

In another terminal, with the provided `DEX_TEST_SERVICES_URL` in the environment:

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 ROOM_HTTP_PORT=18080 \
  java --enable-native-access=ALL-UNNAMED -Djava.io.tmpdir="$PWD/.work/jvm" \
  -jar target/room-service-1.0.0.jar
```

The controller defaults to loopback, port 8080, Dex at `127.0.0.1:8801`, cache at `.work/blob-cache`, and Attribute Store `rooms`. Override with `ROOM_HTTP_HOST`, `ROOM_HTTP_PORT`, `DEX_SERVER_ADDRESS`, `ROOM_CACHE_DIR`, or `ROOM_ATTRIBUTE_STORE`. Set `ROOM_ATTRIBUTE_STORE=off` for a local workflow-only run on a Dex server without PostgreSQL. The store selection is applied when a room Flow starts. An analytics-enabled deployment should use the same store configuration for every room.

## Controller API

All room routes use `/rooms/{hotel_code}/{room_number}`. Below, `room` is the full snapshot, including its revision, registration number, and nullable key-card result.

| Method and suffix | Request | Response |
| --- | --- | --- |
| `POST` | Original `status`, `rate_class`, `housekeeping_notes`, and optional `last_cleaned_at` | `200` with room as soon as registration commits. A repeat of the original details returns the current room. Different original details get `409`. If registration is still pending after 25 seconds, retry the same request after a `503`. |
| `GET` | No body | `200` with the room, `202` during registration, or `404` for an unknown room. |
| `PATCH` | `expected_revision` and one or more of the four mutable fields | `200` with the committed room. On `409`, refresh and retry the intended edit using the new revision. If a request times out, refresh to check whether the edit was applied. |
| `GET ?after_revision=N` | Last displayed revision | `200` with the latest room once its revision exceeds `N`, or `204` after a 25-second wait with no newer room. Reissue the wait after each response or connection failure using the last displayed revision. |
| `POST /projection` | No body. Operator use after a dropped Attribute Store write. | `202` queues another sync of the current room. The room revision stays the same. |

```sh
room=http://127.0.0.1:18080/rooms/BER01/0101
curl -fsS -X POST "$room" -H 'Content-Type: application/json' \
  -d '{"status":"CLEAN_AND_VACANT","rate_class":"STANDARD","housekeeping_notes":"","last_cleaned_at":"2026-11-29T10:00:00Z"}'
curl -fsS "$room"
# Use the revision returned by GET. If another write wins, refresh before retrying.
curl -fsS -X PATCH "$room" -H 'Content-Type: application/json' \
  -d '{"expected_revision":1,"status":"OCCUPIED"}'
curl -fsS "$room?after_revision=1"
```

The four status values are `CLEAN_AND_VACANT`, `OCCUPIED`, `NEEDS_CLEANING`, and `OUT_OF_ORDER`. Omit patch fields to leave them as they are. A null `last_cleaned_at` means there is no recorded cleaning time. An unchanged edit succeeds at the same revision.

## SQL

`public.room_states` has one row per `(hotel_code, room_number)`. Named columns are generated from the projected JSON snapshot. Cast the ISO-8601 cleaning time when using PostgreSQL timestamp operators. If Dex reports a dropped sync, call the projection endpoint for the affected room and check its SQL revision against the controller.

```sql
SELECT hotel_code, room_number, status, rate_class,
       last_cleaned_at::timestamptz AS last_cleaned,
       revision, key_cards
FROM public.room_states
WHERE status = 'CLEAN_AND_VACANT';
```

## Assumptions

- Hotel codes and room numbers are case-sensitive identifiers of up to 64 ASCII letters, digits, underscores, and hyphens, starting with a letter or digit. Room numbers are strings and retain leading zeros.
- Duplicate registration compares the original details. Timestamps with different representations of the same instant are equal. Staff supply cleaning times explicitly and can set any listed status.
- The controller is intended for a trusted local or internal caller. The deployment's API gateway handles staff authentication and access to the operator endpoint.
- The two providers document idempotency and success responses. Provider errors retry with the original reference. Room Flows remain active for the lifetime of the room.

## Verification

```sh
dexcli visualize src/main/java/hotel/RoomFlow.java --lint app --json --out -
```

The local verification used the supplied PMS and key-card services, a dedicated Dex development server, and PostgreSQL 17. Concurrent duplicate registration produced one PMS Step and one key-card setup Step in Dex history. The registration response returned while key cards were pending. Concurrent edits produced one success and one conflict, and the retry and later key-card result preserved both edits. The watch woke on a committed edit, timed out when idle, and caught up after reconnecting. PostgreSQL matched the authoritative room snapshot.
