# Room state with Dex

A `RoomFlow` owns each room for its lifetime. The controller exposes `register`, `get`, `change`, `waitForChange`, and `resync`. `src/demo.ts` exercises the boundary; no UI or external service is used. The key-card function returns a fixed result.

## Model and guarantees

- The Flow ID encodes hotel code and room number separately. A SHA-256 hash of the complete, canonically ordered registration is the start request ID. Initial room, registration, and revision Attributes commit with the start, so registration can return before the setup Step finishes. Replays attach to the same run; a different registration is refused. Registration always compares the original details, even after staff change the room.
- The setup Step runs separately and records its result through a short Step holding the same room lock as staff changes. Every change increments a durable revision. `change` takes the revision displayed to the user; a stale revision or lock conflict returns `applied: false`, so the caller can refresh and try again. Submit all four mutable fields together. `lastCleaned` is a UTC ISO timestamp supplied by the caller or null; a status change does not silently invent a cleaning time.
- `waitForChange` waits for a revision greater than the screen's last revision, then reads the room and revision in one snapshot. Changes may coalesce. After a timeout or disconnected wait, call it again with the last displayed revision. An error is not an indication that no change occurred.
- The initial state and every later room/revision write are synced by Dex to `room_states`; SQL is read-only for analysts and never drives decisions. The `room` JSONB column contains the fields, and `revision` is a bigint. The table key is the encoded Flow ID. Dex retries asynchronous projection, but can drop entries after its retry window; monitor `dexzd_attribute_sync_dropped_entries_total`, compare with `get`, and invoke `resync` for the affected room. This rewrites the current Attributes through the Flow without changing the revision.
- The stub is deterministic. When replacing it, the provider must implement idempotent setup using the supplied stable key, and reconcile uncertain outcomes. A durable Step can be retried after the provider acted; Dex alone cannot guarantee a non-idempotent external effect happens exactly once. Set an appropriate timeout and heartbeat for the real service.
- This is a minimal trusted controller library, not an authentication boundary. A production caller must authenticate managers, front-desk staff, and housekeepers and authorize their operations. Keep these long-lived Flows and their data retained for as long as the rooms exist. Never reuse IDs for another room.

## Run

Use Node 24 and Dex CLI compatible with the installed SDK. Install with `npm ci`, create the tables in `sql/room_states.sql` in PostgreSQL, and grant the Dex server role SELECT, INSERT, and UPDATE on both tables. Set `DEX_ZD_ATTRIBUTE_STORE_DSN_ROOMS` to the PostgreSQL DSN in the Dex server environment. Render and start the local stack:

```sh
npm run build
npm run visualize
dexcli dev --open=false --flow-rendering-dir definitions --attribute-store-config attribute-store.yaml
```

In another terminal, set `DEX_ADDRESS` to the server address printed by `dexcli dev`, then run `node dist/demo.js`. The demo uses a fixed room identity, so choose a fresh Dex data directory for a clean repeat. An application can import `createController`, keep it running while serving requests, and call `close` during shutdown. The database and fencing tables must exist before starting Dex. The DSN belongs in the environment, not the YAML or Flow state.

The graph was rendered with dexcli 1.48.0 and is valid (with warnings for the non-form start and the initial registration Attribute). Local verification exercised Flow behavior on server-zd 0.1.37 without the PostgreSQL store selected in a temporary build. The sandbox refused PostgreSQL shared-memory creation, so the configured projection and the full demo with its store remain unverified. The Dex Web instance at http://127.0.0.1:8802 was started without the store and cannot run the normal controller configuration.
