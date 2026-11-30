# Hotel room state (Dex, TypeScript)

One long-lived `RoomFlow` per room, Flow ID `<hotelCode>~<roomNumber>`. Its Attributes are the room's live state.

- `src/room-flow.ts` Flow, Steps, change RPC · `src/key-cards.ts` fake key-card service
- `src/room-app.ts` Worker + Client and the user actions · `src/controller.ts` / `src/main.ts` controller and demo
- `sql/room_states.sql`, `attribute-store.yaml` the `room_states` table and its Dex Attribute Store sync

Behavior
- **Register**: `startFlow` returns once the record is saved (initial Attributes commit with the start). `SetUpKeyCards` then runs as a Step and `RecordKeyCardResult` adds the result. The request ID is a hash of all details with ignore-already-started and `DISALLOW`: same details return the existing room and cards are set up once; different details raise `RoomConflictError`.
- **Change**: `applyRoomChange` RPC applies a partial change under a lock on `revision`, which every writer (RPC and Steps) takes. A held lock fails the RPC before the handler runs; after 2 short retries the caller gets `TryAgainError`. Nothing is overwritten silently.
- **Front desk**: `watchRoom` reads, then waits for `revision` to exceed the one shown, then re-reads. It can skip states but never stays stale.
- **Analysts**: Attributes sync to `room_states` (eventual, seconds). The Flow is the only writer; give analysts `SELECT` only.

Run (verified locally against `dexcli dev` and Postgres)
```
npm install && npx tsc
psql <db> -f sql/room_states.sql        # before the Server starts
dexcli dev --attribute-store-config attribute-store.yaml   # note the printed Server address
node dist/main.js <server-address> H1 101
```
Notes: `lastCleanedAt` is supplied by the trusted caller (Flows do not read the wall clock). New rooms start `clean_vacant`. Hotel codes and room numbers may not contain `~`. `dexcli visualize` is valid; its one warning is that the start form's type lives in another file.
