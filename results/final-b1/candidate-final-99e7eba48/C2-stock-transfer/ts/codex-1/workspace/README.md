# Warehouse transfers (prototype)

This is a local TypeScript Dex Flow and command-line controller. It uses the released `@superdurable/dex` SDK and fixed-result warehouse functions: the stock check returns 100, and every operation and reversal succeeds without storing stock or ledgers. No real service is called. No UI or human action beyond starting a transfer is required.

**Not production-ready:** This prototype does not yet satisfy the strict time and recovery guarantees. Dex's retry total duration starts when a worker receives the first attempt, is checked only after failure, and cannot cut a running or queued attempt short. Therefore the 1-hour forward and 1-day reversal settings are retry budgets, not hard deadlines. Reversal calls share a single 1-day retry budget, but recovery can exceed it. A durable watchdog and a warehouse protocol that can settle uncertain in-flight requests are needed before real use. If recovery exhausts retries, status is `failed` and stage is `recovery-unconfirmed`; restoration has not been established.

The replay in recovery deliberately completes the possibly applied forward operation using the same reference before reversing it. This requires the real warehouse to persist operation deduplication across restarts and to return success on replay of an already-applied operation. Reversal references must also be persisted and deduplicated. The fixed-result functions do not demonstrate or test those properties. A real integration must also ensure that a timed-out request cannot apply after its confirmed reversal, and must serialize or atomically reserve source stock across concurrent transfers and other stock changes; a separate availability read cannot guarantee this by itself. These requirements go beyond the supplied reference deduplication guarantee.

The business assumption is that the quantity is a positive integer, source and destination differ, and one transfer ID is never reused. A matching ID and request are retryable; a different request with the same ID conflicts. The optional note is passed unchanged to warehouse functions. The source stock check retries with a 1-hour budget; if it cannot complete, the transfer fails without mutations. A refused transfer changes no warehouse data. Operations proceed in dispatch, remove, arrival, add order. Recovery reverses in the opposite order, including the possibly applied stage, after replaying it. The Flow stores status and the last confirmed stage as Dex Attributes; no external database or connector is used.

## Run

Requires Node 22 or 24, npm and a compatible `dexcli`. Install with `npm ci`, then `npm run build`. Start Dex in one terminal:

```
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

Set `DEX_SERVER` to the server address printed by that command (the controller defaults to `localhost:8080`). Start a worker in a second terminal and issue commands in another:

```
DEX_SERVER=127.0.0.1:8801 npm start -- worker
DEX_SERVER=127.0.0.1:8801 npm start -- start transfer-1 source destination product 5 optional note
DEX_SERVER=127.0.0.1:8801 npm start -- status transfer-1
```

Run `npm run visualize` after changing the Flow. The controller exposes only start and read; there are no other user actions. The sample has no authentication and is for local use.
