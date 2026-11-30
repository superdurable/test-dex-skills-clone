# Hotel room state (Dex, Java)

One durable `RoomFlow` per room, Flow ID `hotelCode.roomNumber`. Dex SDK `io.superdurable:dex-sdk:1.45.2`, `dexcli` 1.48.0.

| Requirement | How |
| --- | --- |
| Register returns when the record is saved | `RoomController.registerRoom` returns after `startFlow`; the start Step `SetUpKeyCards` runs the minutes-long key-card call afterwards and `RecordKeyCardResult` adds the result (`key_card_result` is `PENDING` until then). |
| Same details = same room, key cards once | Flow ID from the room, Request ID = SHA-256 of all details, `ignoreAlreadyStarted`, reuse policy `DISALLOW`. Different details give `RoomConflictException`. The key-card call also carries a Flow-ID idempotency key. |
| No lost concurrent change | RPC `applyRoomChange` locks `revision` and compares `expectedRevision`. A stale or locked change returns `TRY_AGAIN` and applies nothing. |
| Front-desk screen | `awaitRoomChange(hotel, room, lastSeenRevision, timeout)` waits for `revision > lastSeen` and returns the latest state (skips intermediate states, never stuck on old ones). |
| SQL for analysts | Attribute Store sync into `room_states` (`sql/room_states.sql`, `config/attribute-store.yaml`). Nothing else writes to it. Eventually consistent. |

Last-cleaned time is a fact reported by the device (`lastCleanedAt`, required when a room becomes `CLEAN_VACANT`); the Flow never reads the wall clock.
Java has no FDG directives for Dex Web in this SDK profile, so none are added.

## Run locally
```
createdb hotel && psql hotel -f sql/room_states.sql        # before the server starts; edit dsn in config/
dexcli dev -attribute-store-config config/attribute-store.yaml
mvn -q compile exec:java -Dexec.args="127.0.0.1:8801"      # RoomApp runs every action
```
`RoomApp` uses a fixed-result key-card function. Production wiring must replace it in `RoomApp` / `RoomFlow`'s constructor.
