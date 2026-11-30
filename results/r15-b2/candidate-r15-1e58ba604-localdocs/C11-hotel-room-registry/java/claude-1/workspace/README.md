# Room state (Dex, Java)

One long-lived `RoomFlow` per room (Flow ID `room~<hotel>~<room>`). Code: `src/main/java/com/hotel/rooms`.

Run: `mvn -q package`, start `dexcli dev` (or any Dex Server), then
`DEX_SERVER_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... CONTROLLER_PORT=8080 ./run.sh`.

Controller (`RoomController`, exposed by `Main` as JSON over HTTP):
- `POST /rooms {hotelCode, roomNumber, rateClass, status?, housekeepingNotes?}` register (200 with the saved record; 409 if the room exists with different details)
- `GET /rooms/{hotel}/{room}` read
- `GET /rooms/{hotel}/{room}/watch?after=<revision>&timeoutSeconds=25` front desk: returns as soon as revision > after (or the current room on timeout); call again with the returned revision
- `PATCH /rooms/{hotel}/{room} {status?, rateClass?, appendNote?, markCleaned?, expectedRevision?}` change (503 `try_again` when not applied; 422 for business refusals)

## Design
- Registration: Step `RequestRegistrationNumber` (PMS, reference `pms:<flowId>`) -> `SaveRoomRecord` (record + number committed; register returns here) -> `SetUpKeyCards` (reference `keys:<flowId>`, 9 min method timeout, 10 min heartbeat timeout, 3 attempts) -> `SaveKeyCardResult`, or `SaveKeyCardFailure` (state FAILED) when retries run out.
- Register request ID = hash of all details with ignore-already-started: same details return the existing room and key cards run once; different details raise already-started -> 409.
- Writers (the `changeRoom` RPC and the Steps that save results) share the `revision` lock. No Step holds it during an external call. A concurrent change gets a lock conflict -> `try_again`; nothing is overwritten. `expectedRevision` lets a screen refuse changes made on a stale view.
- Front desk: every change bumps the scalar `revision`; `watch` waits on an Attribute match against the current value, so it can skip intermediate states but never stays on an old one.
- Analysts: Attributes are synced to table `room_states` by Attribute Store sync (`schema.sql`, `attribute-store.yaml`). Nobody writes the table. Sync is on only when `ATTRIBUTE_STORE_NAME=room_states` is set and the Server runs with the store config (a Server without a store rejects the name; PostgreSQL is not provided in this test, so sync was NOT run here).

## Assumptions
- Statuses: CLEAN_VACANT, OCCUPIED, NEEDS_CLEANING, OUT_OF_ORDER. A new room starts CLEAN_VACANT unless given. `markCleaned` sets CLEAN_VACANT and the cleaned time; refused when the room is OCCUPIED.
- Hotel code and room number must not contain `~` (`:` is reserved by Dex in Flow IDs).
- `last_cleaned_at` is ISO-8601 text in the table (cast to timestamptz in SQL).
- Registration-number retries are bounded only by Dex defaults (4 h); no failure route for PMS.
- Key-card failure after retries is recorded as `FAILED`; re-setup is not offered.
- Verified locally against `dexcli dev` and the provided services: register, repeat, conflict, concurrent changes (one applied, others 503), watch, key-card result appended. Not verified: PostgreSQL sync, `dexcli visualize`.
