# Room state with Dex

A room is a long-lived `RoomFlow` whose ID is a SHA-256 hash of a length-prefixed hotel code and room number. The original registration and current state are durable Flow Attributes. The controller starts the Flow with all initial Attributes in the start commit, then reads the room; it never waits for key-card setup. A request identity hashes all registration details. An identical start returns the existing run; a different registration is checked against the immutable original and rejected. ID reuse is disallowed. Keep Dex's Flow data indefinitely for these room records; purging a room removes its identity and permits re-registration.

The first Step calls the fixed `keyCardSetup` function; a second, short locked Step records the result and increments the revision. The stub is deterministic and has no real side effect. A real provider must accept the supplied Flow ID as an idempotency key and reconcile uncertain outcomes, because Dex can retry an execution after a lost response. The timeout and retry budget allow a several-minute call. The record Step and staff RPC use the same lock. Staff submit the revision they read and a full replacement of the editable fields. A stale revision or lock conflict returns `applied=false`; fetch the current state and retry after reviewing it. A caller that loses an RPC response must read the room before deciding whether to retry.

`waitForChange` long-polls for a revision greater than the one displayed and reads the latest state via RPC. Call it again with the returned revision, including after a timeout or reconnection. All visible writes increment that revision in the same commit, so rapid intermediate states may be skipped without missing the current state. `lastCleaned` is an optional ISO-8601 instant supplied by staff; status transitions are unrestricted. Room and hotel identifiers are case-sensitive. Notes are required but can be empty. This minimal controller assumes a trusted caller; authentication and role enforcement belong at a real service boundary.

## Run

Requires Java 17+, Maven, compatible Dex Server/CLI, and PostgreSQL. The SDK dependency is the released `io.superdurable:dex-sdk:1.45.2`. This was compiled with Java 26 and run against dexcli 1.48.0 / server-zd 0.1.37.

1. Create a PostgreSQL database and run `psql "$DATABASE_URL" -f schema.sql` before starting the server. Set `dsn` in `attribute-store.yaml` to the database connection string; protect that file if it contains credentials. The sample DSN targets a local `rooms` database on port 55433.
2. Run `dexcli visualize src/main/java/hotel/RoomFlow.java --schema-version 2.0 --json --out definitions/room`, then `dexcli dev --open=false --attribute-store-config attribute-store.yaml --flow-rendering-dir definitions`. Note the printed Server address.
3. Run `DEX_ADDRESS=127.0.0.1:8801 mvn compile exec:java`, substituting the printed address. The controller prints its commands; for example:

```
register|H1|101|CLEAN_VACANT|standard||
get|H1|101
change|H1|101|1|OCCUPIED|standard|Guest checked in|
wait|H1|101|2
quit
```

Use the actual revision returned by `get` instead of assuming 1: the asynchronous key-card Step can race the read. The command-line `wait` blocks for up to 30 seconds; a real screen uses the controller in a separate request or thread. The timestamp field accepts an instant such as `2026-11-24T18:00:00Z`, or empty for unknown.

For testing only, `DEX_DISABLE_PROJECTION=true` permits a server without the `rooms` store. Runs started this way do not project; use a fresh server/data directory for the configured version.

## Reporting and operations

Dex projects the opted-in scalar Attributes asynchronously to `room_states`, keyed by `flow_id`. `hotel_code` and `room_number` remain ordinary queryable columns. Analysts should have SELECT-only access. The Flow remains authoritative. Projection failures do not block room changes: Dex retries only for a bounded interval and may drop updates; it does not automatically backfill. Monitor server sync errors and reconcile affected rooms from Dex through their owner before relying on reporting after an outage. Normal delivery is at least once and eventually consistent; no fixed maximum lag is guaranteed. Schema and store configuration must exist before server startup.

`mvn package` checks the Java build. `dexcli visualize` above validates FDG 2.0; `definitions/room.json` is the generated graph. Long-lived Flow, Step, Attribute, and DTO names are compatibility contracts for future releases.
