# Gym directory and check-in log

One `GymFlow` owns a gym from joining until its close command drains the check-in queue. No member has a separate Flow. The controller is an in-process application boundary, with no UI or external services. The demonstration uses fixed member and check-in facts. Use this behind a trusted staff authorization boundary; it does not implement authentication or authorization.

## Run

Use Node 22 or 24 (the SDK's supported LTS versions), npm, and `dexcli`. Install with `npm ci`, then:

```sh
npm run build
npm run visualize
dexcli dev --flow-rendering-dir definitions
DEX_ADDRESS=127.0.0.1:8805 npm run demo
```

Use the server address printed by `dexcli dev`; its ports can differ. `startApplication` in `src/controller.ts` exposes open, register, update, lookup, check-in, page, close, and shutdown operations. The demo creates a unique gym, exercises the operations, and closes it. Calls return Dex errors to the caller, including `RpcLockConflictError`: the staff client can retry the rejected member update after reading the latest member. No lock conflict is silently discarded.

## Design and contracts

* Card identity is `trim().toUpperCase()` and empty values are rejected. SHA-256's first unsigned 32 bits modulo 1024 selects a fixed partition. A partition stores a dictionary keyed by the entire canonical card; hash collisions do not merge members. Each register/update loads and locks only that partition; lookup loads only that partition. Different partitions can proceed concurrently, while members sharing a partition can conflict. Partition count, hash and canonicalization are persistent schema and require migration if changed. Duplicate registrations return false. Updates apply a field patch under the same lock and return the updated record; a concurrent lock conflict is a retryable rejection.
* Check-in RPCs enqueue durable commands; acceptance means queued, not yet reflected in a page. One Step consumes commands in commit order and appends to a current chunk; full 100-entry chunks become immutable. The order is append/acceptance order, not a sort by the supplied timestamp. The caller supplies the actual check-in timestamp. A caller that retries after an uncertain RPC outcome can create a duplicate: use a stable event ID and deduplication if exactly-once submission is required.
* `getLogPage(gymId)` snapshots the current committed count. Save its returned `token` to reread that exact page and use `nextToken` for the next older page. Each request loads at most two archived chunks plus the current chunk. Pages contain at most 100 entries, newest first, and remain stable after further check-ins. No history retention limit is applied. The first page can omit recently accepted commands until the consumer commits them; `getLogCount` exposes committed progress.
* Close is queued after earlier commands. The Step drains pending commands and atomically completes only if the queue is empty. A call racing closure can be rejected by Dex; callers must treat a closed gym as unavailable. Dex retains the closed Flow's Attributes according to server retention; closure does not mean physical erasure. The demo reads a retained Attribute after closure.
* Opening uses the gym ID as Flow ID, a deterministic request ID, and disallows ID reuse. Rejoining under the same ID requires a distinct lifecycle identity or an explicit retention/reuse policy. No SubFlows, provider credentials, or connectors are needed. The sole Step has no external effects. Start input is always false; the Step owns the transition to closing.

The controller must be used for selective partition locks and loads: direct invocations of the underlying RPCs must apply the same options. Restrict access to the Dex server and registered RPCs to trusted application code. Validate calendar dates and enforce domain-specific card/tier rules at the trusted boundary if those rules are defined.
