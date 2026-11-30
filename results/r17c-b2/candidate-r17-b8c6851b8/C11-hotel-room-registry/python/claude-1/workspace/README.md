# Hotel room state (Dex, Python)

One long-lived `RoomFlow` per room (Flow ID `room~<hotel_code>~<room_number>`).

Run: `pip install -e .`, set `DEX_SERVER_ADDRESS` (default `localhost:8801`) and `DEX_TEST_SERVICES_URL`, then
`python -m hotel_rooms.controller serve` (Worker) and `register | change | get | watch` as clients, or use
`hotel_rooms.controller.Controller` from code. Tests: `pip install -e .[test]; pytest tests`.

SQL: create tables from `deploy/schema.sql` and start the Dex Server with `deploy/attribute-store.yaml`
(`DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS`), e.g. `dexcli dev -attribute-store-config deploy/attribute-store.yaml`.

Design
- register: start with request ID = hash of the details (same details -> same run; different -> refused). Step 1 asks PMS (reference = Flow ID),
  Step 2 saves the number (register returns here), Step 3 calls key cards (reference = Flow ID, no lock held, 10 min timeout), Step 4 saves the result.
- change: RPC `change_room` holds one lock (the `revision` Attribute) for read-modify-write; busy/stale/unknown -> `TryAgainError`.
- watch: `revision` bumps on every change; `watch_room(after_revision)` waits for revision > seen, then re-reads.
- analysts: Attribute Store sync of the room Attributes into `room_states`.
