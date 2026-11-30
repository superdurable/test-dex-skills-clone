# Warehouse transfer

A `WarehouseTransfer` Flow owns one transfer. Its initial status is `in progress`; the stock check either refuses it or advances through dispatch, removal, arrival, and addition. Each operation is its own synchronous durable Step. Each reference is derived from the Flow ID, stage and direction. On exhausted retries, recovery retries the uncertain last operation with its original reference and reverses that and all preceding stages in reverse order, using separate stable reversal references. The recovery Attribute is `restored` or `unresolved`; a failed status by itself does not establish that restoration succeeded.

The controller in `src/controller.ts` exposes `start(id, input)`, `read(id)` and `close()`. Start is the only user action in this process; the stages are automatic. Use a unique permanent ID for each logical transfer, and retry the same ID only with the identical input. A successful start is acceptance, not completion. Read returns `{status, reversal}` or `undefined` for an unknown ID. Dex retains the terminal Attributes according to its configured retention policy. The injected warehouse functions currently return fixed results: stock is 100 and operations succeed without side effects.

Run a compatible Dex Server, for example `dexcli dev -open=false`, then use Node 22 or 24 and `npm install`. Example:

```ts
import { createController } from './src/controller.js';
const controller = await createController('127.0.0.1:8801');
try {
  await controller.start('transfer-123', {source:'A', destination:'B', product:'widget', quantity:4, note:'restock'});
  console.log(await controller.read('transfer-123'));
} finally { await controller.close(); }
```

`npm run build` checks types. `src/check.ts` is a small integration check against a Dex Server on port 29491; it checks the completed and refused paths.

## Guarantees and limits

* A real warehouse adapter must implement atomic, persistent deduplication for every reference, including reversals, and retain those records for the lifetime of possible retries. It must honor cancellation and ensure a timed-out request cannot apply after its reversal. A successful repeat of a reference must confirm completion of the original operation. Recovery deliberately retries an uncertain operation before reversing it; that retry can cause the operation to take effect for the first time during recovery.
* The availability check alone does not reserve stock. Concurrent transfers or other stock movements can invalidate it. A real service needs a reservation or an atomic conditional removal and an agreed compensation protocol to enforce the stock requirement under concurrency.
* A service unavailable throughout recovery cannot be guaranteed restored within one day. This implementation records `failed` with `reversal: unresolved` after the retry budget; manual reconciliation or a service-specific recovery mechanism is then required. Idempotency alone cannot prove whether an unavailable service applied a timed-out call.
* Dex's `totalDurationMs` is a retry scheduling budget, not a hard wall-clock deadline. It starts at the first worker handout, is checked after failures, and queued attempts or an in-flight attempt may extend beyond the budget. Each attempt has a 10-second timeout. Worker outages can delay both work and recovery. Consequently the one-hour and one-day limits are approximate, not strict deadlines.
* An unresolved recovery, exhausted stock check, or operational failure has status `failed`; only `reversal: restored` confirms this process completed its compensations. No claim of restored stock is made for unresolved recovery.
