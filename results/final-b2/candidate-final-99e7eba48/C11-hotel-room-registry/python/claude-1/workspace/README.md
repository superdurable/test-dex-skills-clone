# Room state (Dex, Python)

One Dex Flow per room (`room-{hotel_code}-{room_number}`), the single writer of the room's live state.

- `room_app/flow.py` – `RoomFlow`: Steps, Attributes, the `change_room` RPC.
- `room_app/external.py` – stubbed key-card service (fixed result).
- `room_app/service.py` – application boundary: `register_room`, `change_room`, `get_room`, `watch_room`; Worker + Client wiring.
- `controller.py` – starts the Worker, runs every action, prints state.
- `schema.sql`, `attribute-store.yaml` – PostgreSQL table `room_states` and the Dex Attribute Store that projects into it.

## Run locally
1. `createdb rooms && psql rooms -f schema.sql` (grant the Dex Server role SELECT/INSERT/UPDATE; analysts SELECT only).
2. `export DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS=postgres://…/rooms`
3. `dexcli dev -attribute-store-config attribute-store.yaml`
4. `uv venv && uv pip install -e . && python controller.py localhost:8801`

## How the requirements are met
- **Fast registration**: `start_flow`, then wait for the first Step (`RegisterRoom`) only. `ProvisionKeyCards` runs afterward (15 min method timeout, 3 attempts, idempotency key = Flow ID) and `RecordKeyCards` adds the result and bumps the revision.
- **Idempotent registration**: request ID = hash of the details, `ignore_already_started`. Same details return the existing room (key cards once); a different request on an existing ID raises `RoomRegistrationConflict`.
- **No lost changes**: `change_room` locks `revision`, and requires `expected_revision` to equal the current one. A mismatch, or lock contention after bounded retries, returns `stale_try_again` and applies nothing.
- **Front desk**: `watch_room` reads, then waits for `revision > shown`. States may be skipped, never stale.
- **Analysts**: Attributes are synced to `room_states` (eventual, read-only for analysts; only the Flow writes).

## Assumptions
- A new room starts `clean_vacant`; rate class is required. Hotel codes are alphanumeric (no `-`).
- "Same details" = same hotel, room, rate class and initial notes as the registration request, even if the room changed since; the Flow type is never closed, so the registration request ID stays known.
- `last_cleaned_at` is the device-supplied `occurred_at` of the change to `clean_vacant` (the Flow never reads the clock).
- Decommissioning, authorization, and retries of key-card setup beyond 3 attempts (status becomes `failed`) are out of scope.
- Verified locally against `dexcli dev` + PostgreSQL with the controller; the Flow graph analyzer reports a valid graph.
