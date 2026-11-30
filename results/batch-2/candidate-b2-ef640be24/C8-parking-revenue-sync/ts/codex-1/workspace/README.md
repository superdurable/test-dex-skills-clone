# Parking treasury agreement (incomplete prototype)

This prototype is **not ready for use**. It compiles, but has not been verified against a Dex Server. Do not use it for financial booking.

`src/parking.ts` contains a draft Flow; `src/controller.ts` exposes start, export now, skip next, retry failed export, skip failed export, and read. Build with `npm ci && npm run build` using Node 22 or 24. Supply a running Dex Server address and a writable BlobCache directory to `createController` and call `close` at shutdown. The meter and ledger functions intentionally return fixed results.

Known gaps that must be resolved before this implements the requested process:

- The meter stub does not define immutable, non-overlapping taking periods. In particular, overlapping exports, skipped exports, and a retry need a stable captured amount and explicit boundaries; the fixed amount cannot validate those semantics.
- The scheduler re-arms its duration timer after processing a command or firing a timer. It does not establish that the six-hour cadence is anchored to the actual trigger time under worker delays or queued simultaneous requests. Queued actions can also target a later export unexpectedly.
- The simulated ledger does not implement or test idempotency. The stable reference is passed, but exactly-once booking depends on the real ledger's behavior and a frozen amount for that reference.
- Aggregate state stores failures in one Attribute and is not suitable for arbitrary agreement sizes. Concurrent action and lock behavior, retry exhaustion and terminal completion have not been exercised on a Server.
- The Flow definition analyzer fails in this environment; no valid FDG or real execution has been demonstrated.
