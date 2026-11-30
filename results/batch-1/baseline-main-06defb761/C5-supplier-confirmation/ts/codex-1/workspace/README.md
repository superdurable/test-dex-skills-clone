# Purchase order process

This is a partial TypeScript Dex implementation. It does **not** satisfy the requested simultaneous-answer tie rule, or guarantee ordering by the actual arrival time of competing requests; see Limitations below.

## Run

Use Node 22 or 24 and a compatible Dex Server. Install with `npm ci`, then run `npm run build`. Start a local server with `dexcli dev` in a separate terminal. The controller is a programmatic API:

```js
import { startController } from './dist/controller.js';
const orders = await startController('127.0.0.1:8801');
try {
  await orders.start('po-42');
  await orders.confirm('po-42', 'Available'); // or decline / cancel
  console.log(await orders.read('po-42'));
} finally {
  await orders.close();
}
```

`start` accepts a stable purchase order ID. `confirm`, `decline`, and `cancel` accept that ID and a 1–500 character note; they return the recorded outcome or `undefined` when the ID is unknown. `read` reads the durable Attribute, including after Flow completion, while the server retains the Flow. The server's retention configuration determines how long outcomes remain readable. The fulfilment function is an intentionally fixed-result substitute.

## Model

One Flow owns each order. Its initial Attribute is `waiting`. The three action RPCs share an Attribute lock and set a terminal outcome once; they wake a waiting Step via a Channel. A durable timer races that wakeup. The Step shares the lock, records cancellation on timeout if no action won, and routes a confirmation to a separate fulfilment Step. The start time defines the 48-hour deadline. The RPC checks that deadline too, so a request processed after it cannot win merely because the timer Step is delayed. The buyer's cancellation uses the same path as supplier actions. A stable idempotency key is passed to the fulfilment stub.

## Limitations

- **The requested precedence is not fully implemented.** RPCs acquire a lock and win in Dex's processing order, which is not necessarily the order requests arrived at a controller. If confirmation and decline arrive simultaneously, whichever obtains the lock wins; confirmation is not guaranteed priority. Lock conflicts are retried a bounded number of times and may be returned to the caller. Fixing this requires an authoritative ordering and tie-breaking mechanism at the trusted ingress that can establish when the set of equally timed arrivals is complete; timestamps from independent clients are insufficient. This implementation must not be used where that requirement is mandatory.
- The deadline check and timer setup use the Worker's wall clock. Clock skew and time between constructing and registering a relative timer can shift the effective boundary. The timer is durable after registration, but may be registered late if no Worker is available. An authoritative server-time ordering mechanism is needed for an exact deadline.
- Authentication and authorization are outside this minimal controller. The caller must enforce buyer and supplier permissions. The fixed-result fulfilment stub always succeeds; a real service needs a bounded call, idempotency, and reconciliation of uncertain results.
- No integration test of timeout, restarts, or simultaneous actions is included. Compilation and a local smoke test of the three actions are not proof of the full concurrency contract.
