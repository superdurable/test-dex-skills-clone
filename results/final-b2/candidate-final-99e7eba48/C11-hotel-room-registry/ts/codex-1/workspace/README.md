# Hotel rooms with Dex

A `RoomFlow` owns one room for its lifetime. Registration atomically creates initial Attributes; key-card setup then runs asynchronously. `RoomController` exposes `register`, `get`, `edit`, and `waitForChange` as TypeScript methods. `startApplication` starts a pull Worker and returns the controller. Node 22 or 24, Dex SDK 1.45.16, and a compatible Dex Server are required. This workspace's Node 26 is outside the SDK's supported range.

## Model and assumptions

- Hotel codes and room numbers are case-sensitive, nonempty strings. The Flow ID is `room-<UTF-8 hotel code in hex>-<UTF-8 room number in hex>`; the pair is unique and reversible. The SQL primary key is this Flow ID. Room fields and key-card state are in `room_state` JSONB; `revision` is a bigint. Example: `SELECT room_state->>'hotelCode', room_state->>'roomNumber', room_state->>'status' FROM room_states;`.
- Registration details include all initial fields. Repeating those original details returns the current room, even after edits. Different registration details are rejected. The deterministic request ID covers all registration fields; Flow IDs cannot be reused. Initial Attributes are saved with the start, so registration does not wait for setup. The result may already include completed setup.
- An edit replaces all editable fields and supplies the revision read by the device. Staff edits and recording the key-card result share the same Attribute lock. Stale revisions and lock contention yield `RetryEdit`; refresh and try again. If an edit response is lost, read the room before deciding whether to submit again. The controller is a trusted boundary; its host must authenticate users and enforce roles.
- The actor supplies the last-cleaned time as a UTC ISO timestamp or null. There are no additional status-transition restrictions. The fixed key-card function returns immediately; a real provider must accept the stable Flow-derived idempotency key or reconcile by it before retrying an uncertain outcome. Dex may retry a Step, so an arbitrary non-idempotent provider cannot guarantee a single external effect.
- A screen calls `get`, renders the returned state, then repeatedly calls `waitForChange` with the returned revision. On timeout or reconnect, call it again with the last rendered revision. Attribute matching detects changes before a wait attaches, and the following atomic snapshot may coalesce intermediate revisions. A disconnected caller must reconnect.
- There is no UI, Connector, real external service call, or direct SQL write by the application. The room Flow stays open and should not be stopped or purged while the room is active.

## Run

1. `npm ci` and `npm run check`. The check compiles and renders the FDG; inspect `definitions/room.json` for `valid: true`.
2. Create `sql/schema.sql` in the target PostgreSQL database. Grant the Dex database role SELECT, INSERT and UPDATE on both tables. Copy `attribute-store.example.yaml` to a local, untracked file and replace its DSN. Keep credentials out of source control.
3. Start `dexcli dev --open=false --attribute-store-config <local-yaml> --flow-rendering-dir definitions`. Use its printed server address. Start the Worker with `DEX_SERVER=<address> npm start`, or import `startApplication` and call its returned `rooms` controller. A separate process using the controller needs the same Flow registry; `startApplication` supplies both.
4. Example from an ES module after `npm run build`:

```js
import { startApplication } from './dist/main.js';
const app = await startApplication('127.0.0.1:8801');
const first = await app.rooms.register({hotelCode:'SEA', roomNumber:'101', status:'clean_and_vacant', rateClass:'standard', housekeepingNotes:'', lastCleanedAt:null});
const saved = await app.rooms.edit('SEA', '101', {expectedRevision:first.revision, status:'occupied', rateClass:'standard', housekeepingNotes:'', lastCleanedAt:null});
const current = await app.rooms.get('SEA', '101');
const changed = await app.rooms.waitForChange('SEA', '101', current.revision, 30000);
await app.close();
```

An edit can race the key-card result, so callers must catch `RetryEdit`, read again, and let the user retry. For a Dex-only demonstration without PostgreSQL, pass `false` as the second argument to `startApplication` or set `ROOMS_POSTGRES=0` for the standalone Worker. This disables projection and does not meet the SQL requirement.

## Projection operations

Dex Attribute Store sync writes room snapshots asynchronously; business decisions never read PostgreSQL. Provision the table and fencing table before server startup. A DSN and database are deliberately not bundled. Dex retries failed projection writes only for its configured retry window and can drop them; monitor its dropped-entry metric and logs. Use `rooms.resyncProjection(hotelCode, roomNumber)` to re-write the authoritative Attributes after a dropped projection; no automatic backfill is provided. Validate SQL lag and outage behavior with the actual PostgreSQL deployment before production use.
