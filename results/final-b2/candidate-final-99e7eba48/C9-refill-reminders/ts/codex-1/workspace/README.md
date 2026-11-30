# Prescription reminders

One Dex Flow owns each prescription's reminder lifecycle. The caller supplies a unique prescription ID and a unique start request ID; IDs are not reusable. `createController` starts the Worker and exposes `start`, `refill`, `stop`, `read`, and `close`. Both user actions require a stable event ID for retries. The first accepted ending reason wins. Reads return durable state, including the count and the unreadable flag. The SMS function is a fixed-result stand-in; no external services are called.

Use Node 24 and the pinned packages. Run `npm ci`, `npm run build`, `dexcli visualize src/reminder.ts --schema-version 2.0 --json --out definitions/prescription-reminder`, and `dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions`. The controller defaults to the local Server at 127.0.0.1:8801. For example:

```js
import { createController } from './dist/controller.js';
const c = await createController();
try {
  await c.start({prescriptionId:'rx-123', phone:'+15550000000', chosenTime:'2026-12-01 09:00 Europe/Berlin'}, 'start-rx-123');
  console.log(await c.read('rx-123'));
  await c.refill('rx-123', 'refill-event-123'); // or c.stop('rx-123', 'stop-event-123')
} finally { await c.close(); }
```

Assumptions: the interval is 72 elapsed hours from successful send completion. Past dates send immediately. Input must be `YYYY-MM-DD HH:mm` followed by an IANA zone; nonexistent and ambiguous daylight-saving times are treated as unreadable. Each prescription ID identifies one fill cycle. A returned action means Dex accepted the action; the caller must retry lock conflicts or transient errors with the same event ID. The sample retries lock conflicts for a bounded period. The stub always succeeds; its reference is stable across retry attempts for a given reminder. No UI, authorization layer, or real gateway is included.

## Material limitations

This is not ready for production or a complete implementation of the requested guarantees:

* The released SDK exposes duration timers, not absolute timers. The first delay is calculated relative to Flow start but starts only when the wait is registered. Queueing or Worker downtime before registration makes the first reminder late by that delay. No exact absolute-time guarantee is provided.
* The shared Dex lock serializes a send attempt and an accepted stop action, but cannot atomically coordinate an outside refill or STOP with a network call already in flight. A gateway with a durable, atomic cancellation/consent check is required to guarantee no delivery after the actual outside event. The fixed SMS stub provides no real deduplication or delivery evidence.
* A gateway timeout after acceptance can be retried with the same reference, but if retries are exhausted or a stop commits between attempts, the sent count can underreport an accepted SMS. A real implementation needs durable gateway lookup/reconciliation and a policy that resolves uncertain sends before reporting a final count. The sample's fixed-result function does not exercise this case.
* The process retries send failures only within a bounded budget; exhausted retries fail the run. Operational recovery is not implemented.
