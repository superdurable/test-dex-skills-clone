# Hotel room state on Dex (TypeScript)

- `src/room-flow.ts` – `RoomFlow`: one long-lived Flow per room (Flow ID `room-<len(hotel)>-<hotel>-<room>`; ":" is reserved by Dex).
  Steps: `BeginRoom` → `ObtainRegistrationNumber` (PMS, reference `pms:<flowId>`) → `RecordRegistration` →
  `SetUpKeyCards` (key-card system, reference `keys:<flowId>`, 10 min method/heartbeat timeout, holds no lock) → `RecordKeyCards`.
  RPC `changeRoom` locks the `revision` Attribute; the recording Steps take the same lock but make no external call.
- `src/app.ts` – application API (register, change, read, watch). `src/controller.ts` – minimal HTTP controller.
- `dex/attribute-store.yaml`, `dex/room_states.sql` – Attribute Store sync into PostgreSQL table `room_states`.

Run: `npm install && npx tsc`, then
`DEX_FLOW_SERVICE_ADDRESS=<dex grpc addr> DEX_TEST_SERVICES_URL=... PORT=3000 node dist/controller.js`.

SQL projection: create the table with `dex/room_states.sql`, start Dex with
`--attribute-store-config dex/attribute-store.yaml` and `DEX_ZD_ATTRIBUTE_STORE_DSN_REVENUE=postgres://...`.
`ATTRIBUTE_STORE_NAME` (default `revenue`; empty disables projection) must match the server's store name.

HTTP: `POST /rooms`, `GET /rooms/:hotel/:room`, `PATCH /rooms/:hotel/:room` (optional `x-request-id` header),
`GET /rooms/:hotel/:room/watch` (server-sent events).
409 with `retry:true` means the change collided and the person must try again; plain 409 means the room exists with different details.
