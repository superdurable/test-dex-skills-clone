# Visa application process

Requires Node 22 or 24, Dex Server, and dexcli. Install with `npm ci`, then `npm run build` and `npm run visualize`. Run `DEX_SERVER_ADDRESS=127.0.0.1:8803 npm start` against the local server, or import `createController` from `dist/controller.js`. The controller owns a Worker and Client; call `close()` on shutdown.

```js
const c = await createController('127.0.0.1:8803');
const { id } = await c.start({ applicationNumber: 'A123', traveler: 'Traveler', documents: ['passport'] });
const snapshot = await c.read(id);
const change = await c.readCheckChange(id); // supply change.resumeToken on the next call
await c.selectPickupSlot(id, '2026-12-01 10:00'); // once status is awaiting pickup
await c.close();
```

One Flow owns one application. Application number is the permanent identity and portal reference. Start requests use a hash of all supplied fields for retry deduplication and prohibit identity reuse. A different request with the same number is a conflict. Documents are references, not uploaded files. The only user action is slot selection; an empty or premature selection is rejected. This controller is a trusted boundary; it does not authenticate callers.

Submission retries at most five attempts using the same portal reference. The three-day security deadline starts when submission commits. A watchdog races the result against the durable timer, while a heartbeat-enabled worker polls every 30 seconds. Each observed change is stored durably and sent to a Dex Stream. Read the snapshot on opening or reconnecting and consume the stream for live updates. Dex Streams are best effort; disconnections or crashes can lose intermediate events, and polling cannot detect portal changes that happen and reverse between lookups. Thus this implementation cannot guarantee delivery of every actual portal transition. The portal must provide a durable change feed for that stronger guarantee. The 14-day Flow timeout routes to withdrawal and traveler notification; withdrawal by reference must work even if submission succeeded but its response was lost. Fixed functions are placeholders: submission always succeeds, the check returns approved, withdrawal and notifications do nothing. Real implementations need bounded calls, idempotent notifications and withdrawal, and appropriate reconciliation for uncertain effects.

Assumptions: submission failure, refusal, and check overdue are final application outcomes; selecting a slot finishes the application. A 14-day expiry applies only while the Flow remains active. The three-day timer wins simultaneous unresolved results. Staff notifications are for failed submission and overdue checks; traveler notification is for expiry. No UI, real service, connector, or access-control layer is included.
