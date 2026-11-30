# Hotel room state (Dex, Java)

- `RoomFlow` – one long-lived Dex Flow per room (Flow ID `room_{hotel}_{room}`); the only writer of room state.
- `Main` – minimal controller (worker + HTTP on 127.0.0.1:$PORT, default 8080).
- `db/` – `room_states` table DDL and Attribute Store config.

Run: `mvn -q compile exec:java` with `DEX_TEST_SERVICES_URL` set, a Dex server at `DEX_SERVER_ADDRESS`
(default `localhost:8801`). Set `ATTRIBUTE_STORE=none` when no PostgreSQL store is configured on the server.

| Action | Call |
|---|---|
| Register | `POST /rooms` `{hotelCode, roomNumber, rateClass, housekeepingNotes?, status?}` → 200 room (409 if different details) |
| Change | `PATCH /rooms/{hotel}/{room}` `{status?, rateClass?, housekeepingNotes?, lastCleanedAt?}` → 200; 409 = not applied, try again |
| Read | `GET /rooms/{hotel}/{room}` |
| Front-desk refresh | `GET /rooms/{hotel}/{room}/watch?after=<last revision seen>` → room when `revision > after`, 204 after 25 s idle (call again) |

## Design
- Register: Step 1 asks the PMS (reference = Flow ID, retry-safe), Step 2 saves the record (revision 1) – the HTTP call returns here. Step 3 runs the minutes-long key-card setup (own heartbeat/timeout, no lock held, fixed reference), Step 4 adds the result under the lock.
- Same details → same Dex start request ID (hash of details) → existing room, key cards once. Different details → refused (409).
- All writers (change RPC, Steps 2 and 4) lock attribute `revision` and bump it; nothing is lost. A lock conflict is retried briefly by the controller, then reported as "not applied, try again".
- Watch waits on the monotonically increasing `revision`, then reads latest state: may skip intermediate states, never stays stale.
- Analysts: Attribute Store sync projects scalar Attributes into `room_states` (eventual, a few seconds); nothing else writes it.

## Assumptions
- New rooms default to status NEEDS_CLEANING; any status may follow any other; setting CLEAN_VACANT without `lastCleanedAt` stamps now.
- Hotel code and room number: letters, digits, `-`.
- The Postgres table/store was not testable here (no PostgreSQL provided); everything else was run against a local `dexcli dev` and the provided services.
