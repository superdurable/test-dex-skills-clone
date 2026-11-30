# Hotel room state on Dex

One top-level `RoomFlow` per room, Flow ID `room.<hotel>.<number>` (Dex rejects `:` in IDs; codes/numbers may use letters, digits, `_`, `-`).

| Requirement | How |
| --- | --- |
| Register returns once saved | `startFlow` commits the room's Attributes with the start. Key cards are set up afterwards by `ProvisionKeyCards` (fixed-result stub in `src/services.ts`), and `RecordKeyCards` adds the result. |
| Same details → same room, key cards once; different → refused | Request ID = hash of all details, `ignoreAlreadyStarted`, `DISALLOW` reuse. A different request ID hits `FlowAlreadyStartedError` → `refused`. |
| No lost changes | Every writer (`changeRoom` RPC, `RecordKeyCards`) takes the `version` lock. A held lock fails fast; the controller retries briefly, then returns `try-again`. Optional `expectedVersion` also yields `try-again` when stale. |
| Front-desk refresh | `watchRoom` reads, then `waitForAttributeMatch(version > seen)`. Every change bumps `version`; versions may be skipped, never missed. |
| Analyst SQL | Attributes with `syncToAttributeStore()` project into `room_states` (read-only for analysts; only the Flow writes). |

Files: `src/room-flow.ts` (process), `src/controller.ts` (register / change / get / watch / start / stop), `src/demo.ts` (exercise every action), `sql/room_states.sql`, `config/attribute-store.yaml`.

## Run
```
npm install && npx tsc
psql ... -f sql/room_states.sql            # create tables BEFORE the server starts
dexcli dev -attribute-store-config config/attribute-store.yaml
DEX_SERVER=127.0.0.1:<dex port> node dist/demo.js <unique-suffix>
```
Verified locally against `dexcli dev` + PostgreSQL: registration, idempotent repeat, conflict refusal, concurrent changes, watch, and rows in `room_states`.

## Assumptions
- Hotel code and room number are in the Flow ID, so `hotel_code` + `room_number` are the table key (store `rowKey`); the other columns are synced Attributes.
- `lastCleanedAt` is supplied by the device (no wall clock in Flow code). Registration `status` is taken from the manager's request.
- Rooms never close; `RoomFlow` stays open (no retirement action requested).
- Re-registering identical details after later changes returns the room's current state, result `registered` in both cases.
- Projection to SQL is eventual; Dex does not backfill a dropped write.
