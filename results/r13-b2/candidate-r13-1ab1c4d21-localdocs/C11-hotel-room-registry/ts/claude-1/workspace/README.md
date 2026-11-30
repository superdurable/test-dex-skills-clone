# Hotel room state on Dex (TypeScript)

One long-lived `RoomFlow` per room, Flow ID `room@<hotel>@<room>` (src/room-flow.ts).

## Run
```
npm install
dexcli dev --dex-port 8801 --web-port 8802 [--attribute-store-config config/attribute-store.yaml]
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=8080 npm start     # needs DEX_TEST_SERVICES_URL
```
Controller (src/controller.ts) routes: `POST /rooms` (register), `GET /rooms/:h/:r`,
`GET /rooms/:h/:r/watch?after=<version>` (front desk; long-poll), `POST /rooms/:h/:r/{changes|check-in|check-out|clean|out-of-order|rate-class|notes}`.
Optional `Idempotency-Key` header on changes. 409 + `retry:true` = change not applied, try again.

## Design
- Register: starts the Flow (request ID = hash of all details; Flow ID = room), waits only for the PMS
  registration number to be saved, then returns. Key cards are set up by a later Step (10 min method
  timeout, 11 min heartbeat timeout, same reference every attempt) and added to the room when ready;
  if retries run out `keyCardState` becomes `failed`. Same details again -> existing room, no second
  setup; different details -> 409.
- Changes: one RPC `changeRoom` holding the room's `version` lock; the registration/key-card steps
  take the same lock. A busy lock fails the RPC at once -> "try again"; nothing is lost.
  `expectedVersion` gives optional stale-edit protection.
- Front desk: every change bumps `version`; `watch` waits on version > the one the screen holds.
- Analysts: all attributes use `syncToAttributeStore`; Flow config names store `room_states`
  (env `ROOM_ATTRIBUTE_STORE`). Create the table with `sql/room_states.sql`, set
  `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOM_STATES`, and use `config/attribute-store.yaml`. If the Dex server has
  no such store, the room starts without the projection and a warning is logged
  (`ROOM_ATTRIBUTE_STORE_REQUIRED=1` makes that an error).
