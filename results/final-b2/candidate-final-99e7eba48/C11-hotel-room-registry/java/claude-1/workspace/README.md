# Hotel room state (Dex, Java)

One long-lived `RoomFlow` per room (Flow ID `room-{hotelCode}-{roomNumber}`) owns the room's state.
Dex SDK `io.superdurable:dex-sdk:1.45.2`.

- `RoomFlow` – state Attributes, key-card Step, `changeRoom` RPC.
- `RoomController` – register, every change action, read, front-desk watch.
- `App` – starts Worker+Client and exercises every action: `mvn compile` then run `com.hotel.rooms.App <dex-server-address>`.
- `sql/room_states.sql`, `config/attribute-store.yaml` – the analysts' table (Attribute Store sync). Create the tables, put the DSN in `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOM_STATES`, then start the Server (locally: `dexcli dev -attribute-store-config ...`).

## How requirements are met
- **Fast register**: `startFlow` commits the record (initial Attributes) and returns; `SetUpKeyCards` (10 min timeout, heartbeat, 3 attempts, failure route) then writes `keycard_result`.
- **Idempotent register**: request ID = hash of all details + `ignoreAlreadyStarted` + `DISALLOW` reuse. Same details → same run, one key-card setup. Different details → `FlowAlreadyStartedException` → `RoomConflictException`.
- **Concurrent changes**: `changeRoom` locks `revision` (a concurrent call fails fast) and requires `expectedRevision` to equal the current revision. Either failure returns `STALE` = "try again". Nothing is overwritten silently.
- **Front desk**: `watchRoom` waits for `revision > seen` (a watermark: may skip states, never misses one), then reads the latest state.
- **Analytics**: every Attribute is synced to `room_states` by the Dex Server (eventual, ~1 s). Nothing else writes the table; the `analyst` role has SELECT only.

## Assumptions
- Hotel code is letters/digits only; room number is letters/digits/`_`/`-` (needed to split the Flow ID into key columns).
- Status transitions: CLEAN_VACANT→OCCUPIED/NEEDS_CLEANING/OUT_OF_ORDER; OCCUPIED→NEEDS_CLEANING; NEEDS_CLEANING→CLEAN_VACANT/OUT_OF_ORDER; OUT_OF_ORDER→NEEDS_CLEANING. New rooms start CLEAN_VACANT.
- Handlers cannot read the clock, so the caller supplies the "cleaned at" time (the controller uses its own clock). `last_cleaned_at` is stored as an RFC 3339 `text` column (cast to timestamptz in SQL).
- Key-card service is stubbed by `KeyCardService.fixed()`.
- Rooms have no Flow timeout (they live as long as the hotel keeps them); hard-delete/decommission is not in scope.
- Verified locally against `dexcli dev` (Server 0.1.37) with a Postgres store: all actions ran and the row synced. No automated tests were added; the FDG/`dexcli visualize` step was not run (Java FDG directives were not checked).
