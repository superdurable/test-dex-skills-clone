# Hotel room state on Dex (Python)

- `hotel/flow.py` – `RoomFlow`, one long-lived Flow per room (Flow ID `room~<hotel>~<room>`).
- `hotel/controller.py` – minimal controller: starts Worker+Client, `register_room`, `change_room`, `get_room`, `watch_room`; CLI via `python -m hotel.controller` (register / change / show / watch / serve).
- `db/` – `room_states.sql` + `attribute-store.yaml` for the analysts' table (`dexcli dev --attribute-store-config db/attribute-store.yaml`).
- `test_e2e.py` – real-server check. Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`; run a `dexcli dev` on a free port and set `DEX_SERVER_ADDRESS`.

Env: `DEX_TEST_SERVICES_URL` (services), `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801),
`ROOM_ATTRIBUTE_STORES` (default `room_states`; empty disables the SQL projection, e.g. when the Dex server has no store configured).

## Design
- Register: start Flow (request ID = hash of the details) → Step asks PMS (reference = Flow ID) → Step saves record + number under lock; register returns once version>0. Key-card setup is a separate Step (no lock, 10 min timeout/heartbeat, reference = Flow ID); `SaveKeyCards` adds the result.
- Same details again: same request ID, Flow not restarted → key cards once. Different details: `RoomConflict`.
- Changes: RPC locking the `version` Attribute, partial updates, optional `expected_version`. Contention → brief retries, then `TryAgain`. Stale/invalid → `ChangeRefused`.
- Front desk: `watch_room` waits for `version > last shown`, then reads; skips fast intermediate states, never stale.
- Analysts: Attribute Store sync into `room_states` (eventually consistent, written only by the Flow).

## Assumptions
- Hotel code / room number must not contain `~`. PostgreSQL wasn't available, so the SQL projection was not exercised; the server needs the store named `room_states` configured.
- "Details" = hotel, room, rate class, initial status, notes; compared against the original registration, not later edits.
- Rooms are never closed/deleted. Room changes before registration finishes are refused.
