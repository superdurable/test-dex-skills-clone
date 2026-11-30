# Hotel rooms on Dex (Python)
- `hotel/room_flow.py` – RoomFlow: one long-lived Flow per room (`room-{hotel}-{room}`).
- `hotel/service.py` – register / change / read / watch API on the Dex Client; `controller.py` – CLI (`demo` runs everything).
- `db/` – `room_states` DDL and Attribute Store config (`dexcli dev --attribute-store-config db/attribute-store.yaml`).
Run: `uv sync; dexcli dev ...; DEX_SERVER_ADDRESS=127.0.0.1:<port> uv run python controller.py demo`.
