# Hotel room state on Dex (TypeScript)

- `src/room-flow.ts` – `RoomFlow`: one long-lived Flow per room (Flow ID `room|<hotel>|<room>`).
- `src/controller.ts` – `startRoomApplication()`: starts Worker + Client, exposes every user action and reads.
- `src/main.ts` – tiny HTTP JSON controller (no UI). `src/smoke.ts` – end-to-end check.
- `sql/room_states.sql`, `attribute-store.yaml` – analyst table and its Dex Attribute Store config.

Run: `npm install && npm run build`, then `DEX_FLOW_SERVICE_ADDRESS=<dex grpc addr> DEX_TEST_SERVICES_URL=<url> npm start`
(`npm run smoke` for the end-to-end check).

## Design
- **Register**: starts the Flow with Request ID = fingerprint of the details. Same details → attaches to the
  existing room (key cards are not set up again); different details → `RoomConflictError`. Step 1 asks the PMS
  (reference = Flow ID), step 2 saves the number, and the call returns then. Step 3 sets up key cards
  (own Step, 10 min timeout/heartbeat, reference = Flow ID, no lock held), step 4 saves the result.
- **Changes**: `updateRoom` RPC patches only the fields given, under one record lock (steps that record results use
  the same lock, but never hold it during external calls). Lock conflicts are retried briefly; if still busy the
  caller gets `TryAgainError` (HTTP 503). Optional `expectedVersion` refuses stale edits.
- **Front desk**: every change bumps `version`; `watchRoom`/`subscribeRoom` wait for a version above the last seen
  one and then read committed state, so intermediate states may be skipped but the screen never stays stale.
- **Analytics**: all room Attributes use `syncToAttributeStore()`, Flow config selects store `room_states`.

## Assumptions
- A new room defaults to `needs_cleaning`; `last_cleaned_at` is set when status becomes `clean_vacant`.
- Registration "details" = hotel, room, rate class, notes, initial status.
- If the Dex server has no Attribute Store `room_states` (PostgreSQL not provided here), the controller logs a warning
  and starts rooms without projection (that was the case in my local test; the projection itself is untested).
- `hotel_code`/`room_number` columns hold the URL-encoded form of the Flow ID parts.
- A room Flow never closes; closed-run retention (7 days) does not apply while it runs.
