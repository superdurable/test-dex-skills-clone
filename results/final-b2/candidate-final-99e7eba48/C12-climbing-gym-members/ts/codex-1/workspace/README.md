# Gym directory and check-in log

A TypeScript application using the released `@superdurable/dex` 1.45.16. A `GymFlow` owns one gym's members and log for its entire lifecycle. The exported controller starts a Worker and Client, starts a gym, and exposes register, update, lookup, check-in, log-page, close, and wait-for-close functions. There is no UI or external service.

## Run

Use Node 22 or 24, npm, and dexcli (verified with 1.48.0):

```sh
npm ci
npm run check
dexcli dev --open=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal use the server address printed by dexcli:

```sh
DEX_ADDRESS=127.0.0.1:8801 npm run demo
```

`src/demo.mjs` is an executable consumer that exercises every controller action against a real local server. `src/controller.ts` is the reusable boundary. Stop it with `stop()` when done. The demo uses a unique gym and closes it.

## Contract and design

- Gym IDs are case-sensitive and map injectively to Flow IDs. `openGym(gym, requestId)` needs a stable request ID on retries; the Flow ID cannot be reused after closure. This assumes a rejoining gym receives a new gym ID. Closure consumes queued check-ins before completing the Flow; `closeGym` acknowledges the request, and `waitClosed` confirms completion. Data follows Dex's retained-run lifecycle; closure does not promise erasure.
- Card numbers are trimmed and uppercased, then must contain 1–100 ASCII letters, digits, or hyphens. Each normalized card is an individual AttributeMap instance: a lookup loads one instance, and a registration or update locks and loads that same instance. Different cards have different locks. Register returns `null` if already present. Update takes the version from a lookup and returns `null` for a missing or stale record; a simultaneous lock conflict throws Dex `RpcLockConflictError`, so fetch the current version and retry the intended changes. All calls must go through the trusted controller: the per-instance lock/load selections are made at this boundary. Production authentication and authorization belong at that boundary.
- `checkIn` accepts a card number and caller-supplied UTC timestamp and queues it durably; it does not require an existing member. The function acknowledges queue acceptance, not completion of log writing. The sole log Step batches arrivals into a mutable chunk of at most 100 and archives full chunks under fixed keys. The log is ordered newest first by durable ingestion sequence, which assumes check-ins arrive in the intended chronological order; the supplied timestamp is recorded, not used to reorder late events. An uncertain client retry can enqueue a duplicate, so callers must reconcile uncertain outcomes rather than blindly retry. No retention cutoff is applied.
- `readLog(gym)` snapshots the latest committed sequence. Its returned `pageToken` identifies that exact page; pass `nextPageToken` for older entries or the original token to reread the same page. It loads at most two archived chunks and the current chunk. The newest page can be shorter than 100. A newly accepted check-in appears once the log Step commits it. Empty pages have token 0. Read pages while the gym is open; close ends its actions.
- No provider services are used, so no Connector, credentials, or fixed-result external-service stub is needed. The application does not invent an external store.

The controller is a small in-process API, not a network authorization boundary. Dex Web is used for local run inspection. Changing stored Flow, RPC, or persistence names requires a compatibility plan for already-open runs.
