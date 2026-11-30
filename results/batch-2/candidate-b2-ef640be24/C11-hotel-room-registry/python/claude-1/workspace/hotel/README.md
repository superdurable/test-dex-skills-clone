# Hotel room registry (Dex, Python)

One long-lived `RoomFlow` per room (Flow ID `room~{hotel}~{number}`). The Flow's Attributes are the room's live state.

- `room_flow.py`: the Flow, Steps and change RPC. `services.py`: fake key-card service.
- `app.py`: Worker + Client and the user actions. `controller.py`: starts it and drives every action.
- `sql/room_states.sql`, `attribute-store.yaml`: the `room_states` table and its Dex Attribute Store sync.

Behavior
- **Register**: `start_flow` returns once the record is saved. `IssueKeyCards` then runs as a Step and `RecordKeyCards` adds the result. Request ID = hash of all details, with `ignore_already_started` + `DISALLOW`. Identical details return the existing room and key cards run once. Different details raise `RoomConflictError`.
- **Change**: the `change_room` RPC carries the version the person saw and runs under a lock on `version`. A stale version, or a lock still held after bounded retries, raises `TryAgainError`. Nothing is overwritten silently.
- **Front desk**: `watch_room` waits for `version` to exceed the last one shown, then re-reads. It may skip states but never stays stale.
- **Analysts**: Attributes sync to `room_states` (eventual). Flows are the only writer. Grant analysts `SELECT` only.

Run
```
uv venv && uv pip install -r requirements.txt
psql -f sql/room_states.sql            # before the Server starts; create roles dex_writer/analyst first
export DEX_ZD_ATTRIBUTE_STORE_DSN_ROOM_STATES=postgres://dex_writer@host/db
dexcli dev --attribute-store-config attribute-store.yaml     # note the printed Dex Server address
.venv/bin/python controller.py <server-address> H1 101
```
Notes: the `decommission` Channel only keeps the Flow open; no action publishes it. Hotel codes and room numbers may not contain `~` or `/`.
