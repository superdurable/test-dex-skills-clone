# Room state with Dex

Each hotel/room pair owns one long-lived `RoomFlow`. The Flow ID contains unpadded URL-safe base64 encodings of the UTF-8 hotel code and room number, separated by a dot. The start atomically stores the initial room and revision. A SHA-256 digest of length-prefixed registration fields is the start request ID and is also stored for conflict reconciliation. Repeating identical registration attaches to that run; a different request for the same room is rejected. The response reads the current saved room and does not wait for key-card work.

The key-card Step uses the Flow ID as its stable idempotency key and returns a fixed result. A separate short Step takes the same revision lock as room changes and merges the result into the latest room. A real replacement must support idempotent setup and reconciliation by that key, with bounded calls and recovery for uncertain outcomes. No actual key-card service is called.

`RoomController` is the minimal trusted in-process boundary. `registerRoom`, `changeRoom`, `getRoom`, and `waitForChange` cover the actions and reads. `changeRoom` replaces the editable fields using the revision from a previous snapshot. An `applied=false` result means the snapshot was stale; a `RetryChangeException` means the lock was busy. In either case refresh and let the user retry. Transport failures can have an unknown outcome; refresh before retrying. `lastCleaned` is an ISO-8601 instant, or an empty string if unknown. A refresh loop should read once, display the snapshot, then call `waitForChange` with its revision and a bounded timeout; on timeout or reconnect, read again and resume. The wait coalesces revisions and the subsequent single read returns a consistent current room/revision pair.

The caller must authenticate and authorize managers for registration and authorized front-desk/housekeeping staff for updates before invoking the controller. This example supplies no network listener or UI. `RoomRuntime` starts and registers the Worker and exposes the controller to the host.

## PostgreSQL projection

Create `schema.sql` in the PostgreSQL database before starting Dex, grant the server role SELECT/INSERT/UPDATE on both tables, and grant analysts SELECT on `room_states`. Set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS` to the server's PostgreSQL connection string; do not put credentials in the YAML. Start the server with:

```sh
dexcli dev --attribute-store-config attribute-store.yaml --flow-rendering-dir definitions --zd-data-dir ./dex-data --open=false
```

Use the printed server address when constructing `RoomRuntime`, or run the worker with `mvn exec:java -Dexec.mainClass=hotel.RoomRuntime -Dexec.args=127.0.0.1:8801`. Example analyst query:

```sql
SELECT hotel_code, room_number, room->>'status' AS status,
       room->>'rateClass' AS rate_class, room->>'housekeepingNotes' AS housekeeping_notes,
       room->>'lastCleaned' AS last_cleaned, room->>'keyCardResult' AS key_card_result, revision
FROM room_states;
```

Dex asynchronously upserts the latest room and revision; the Flow is authoritative. Projection delivery can be dropped after the server's bounded retry window, so monitor `dexzd_attribute_sync_dropped_entries_total`, compare affected rows with Flow Attributes, and repair by writing the current Attributes through the Flow. Do not write the table directly. An operator can call `repairRoomProjection` on the controller to re-emit the current values through the Flow after an outage; protect that operation at the trusted boundary. Configure retention so room Flows are never purged while rooms exist.

## Build and graph

Requires Java 17+, Maven, dexcli 1.48.0 and a compatible Dex server. The Maven manifest pins released `io.superdurable:dex-sdk:1.45.2`. Run `./check.sh` to build and validate the FDG. The database and server are external runtime prerequisites. The fixed key-card result requires no connector or credentials.
