# Parking treasury agreement

A TypeScript Dex Flow and command-line controller. Requires Node 24, npm and a compatible `dexcli`. The SDK is pinned to `@superdurable/dex` 1.45.16; the local run was checked with dexcli 1.48.0 and server-zd 0.1.37.

```sh
npm ci
npm run check
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In a separate terminal; use DEX_ADDRESS if dexcli chose a different port:
npm run serve
# In another terminal:
npm start -- start council-2026 360
npm start -- now council-2026
npm start -- skip-next council-2026
npm start -- state council-2026
npm start -- retry council-2026 7
npm start -- skip-failed council-2026 9
```

Keep the worker running. The controller reports acceptance of an action, not completion; inspect `state` for the result. `state` includes every export, count of resolved exports (`done`), and each failure and its reason. The controller is a trusted local operator boundary and does not implement authentication. An agreement ID must be unique; a repeated start with the same ID and count attaches to the same run, while a different count conflicts.

For a deterministic failure demonstration, start the worker with `FIXED_LEDGER_FAILURES=1,2 npm run serve`. Exports 1 and 2 will fail all three attempts. Stop the worker and restart without that variable to simulate repairing the ledger before retrying. All workers for a server must use the same setting. These functions do not call external services.

## Model and assumptions

One Flow owns one agreement. The scheduler races a six-hour durable timer against an operator request; scheduling a booking and the next wait happen in parallel. Each booking uses `<flow-id>:export:<number>` as its stable ledger reference across automatic and manual attempts. Three failed attempts lead to a per-export ChannelMap wait; a decision is accepted only for an export currently waiting for one. Separate failed exports can be decided independently. An agreement completes when every scheduled slot is booked or skipped, including recovery of failures.

An early or skipped next export consumes the next numbered slot. Skipped scheduled slots leave takings to be included in the next attempted export. A failed export retains its own amount; skipping that failed export abandons that amount, as an explicit operator decision. The example meter returns 100 cents per numbered slot, and a next booking aggregates uncaptured slots. These slot-based fixed amounts are illustrative; a real meter integration must durably snapshot exact non-overlapping time ranges and amounts, including handling concurrent exports and failed bookings. The example ledger always accepts, unless configured to return the fixed rejection above. A real ledger must durably deduplicate that reference, retain it for the agreement's lifetime, and handle an unknown response by replaying or querying the same reference. Exactly-once external booking depends on that ledger contract; it is not demonstrated by the no-effect stub.

The number of slots is restricted to 1–10,000 to bound the state Attribute; it is fixed at start. Only one next-export request may be outstanding. A request is applied when its waiting Step executes. If a timer and request become ready together, Dex selects a condition; any unconsumed request applies to the following slot.

**Timing limitation:** Dex SDK 1.45.16 provides relative timers whose duration starts when the Server installs the wait. The first wait follows agreement initialization, and subsequent waits follow the preceding schedule decision. Thus Worker or server scheduling delays shift the timer anchor, including after an operator action; the implementation does not guarantee an exact six-hour rhythm counted from the actual start or action time. Booking duration itself does not delay the next timer. Strict wall-clock alignment needs an absolute durable deadline capability or a reliable external scheduling design; this implementation should not be used where that precision is required.

## Validation

`npm run check` builds the project and renders the FDG, failing on analyzer errors. With a local server, `parking-demo-1` completed with booking, skip, and booking; the last amount included the skipped slot. In `parking-demo-failure`, exports 1 and 2 exhausted retries, export 3 booked while they waited, then export 2 was skipped and export 1 retried to complete. This exercises Dex with fixed-result services, not a real ledger. Timer precision, two-hour operations, restart recovery under uncertain external outcomes, and production authentication were not verified.
