# Purchase order decision

A TypeScript Dex Flow per purchase order. The first decision step waits on confirmation, decline, buyer cancellation, and a durable 48-hour timer. The selected outcome and supplier note (or cancellation reason) are stored as a retained Dex Attribute before the fixed-result fulfilment or closure step runs. The first declared response channel is confirmation, so it wins when multiple channels are ready together. The fixed service functions are in `src/purchase-order.ts`; they use no network.

## Run locally

Requires Node 22 or 24, `dexcli`, and a Dex Server compatible with SDK 1.45.16. Install using `npm ci`, then `npm run build` and `npm run visualize`. Start `dexcli dev --open=false --flow-rendering-dir build` and use its printed server address in `DEX_ADDRESS`. Keep a worker running:

```sh
DEX_ADDRESS=127.0.0.1:8801 npm start -- serve
```

In another terminal, use the controller (set `DEX_ADDRESS` to the printed address):

```sh
npm start -- start PO-42 supplier-1
npm start -- confirm PO-42 'We can supply it'
npm start -- decline PO-42 'Out of stock'
npm start -- cancel PO-42 'Sourcing elsewhere'
npm start -- read PO-42
```

Each command is independent; use a different purchase order ID for a new decision. Start retries with the same order and supplier attach to the same run, while a conflicting supplier fails. Action `accepted: true` means the RPC queued the action, not that it won. Read the outcome to learn the decision; `waiting` can be returned while the decision is being processed. A late action against a closed run returns `accepted: false` and the retained outcome. A missing order is an error. Confirmation and decline notes are limited to 500 characters. The controller is a trusted local boundary; production authentication and buyer/supplier authorization must be added at its caller.

## Model and limitations

The Flow owns one lifecycle and its durable state. `AwaitAnswer` is the only channel consumer; `FulfilOrder` and `CloseOrder` are separate retry boundaries with stable idempotency keys and bounded execution time. No external connector or UI is used. Run retention is controlled by the Dex Server and must be configured to meet the desired outcome retention period. Service implementations are fixed results; real fulfilment and closure need idempotent, bounded implementations and reconciliation for uncertain results.

The duration timer starts when Dex installs the waiting step, which can be later than the accepted start if the Worker is unavailable. Consequently this implementation does not guarantee cancellation exactly 48 hours after purchase order placement in that case. Dex's `anyOf` chooses the first declared channel if multiple conditions are already ready when the wait is evaluated; it does not establish an absolute arrival-time ordering for events queued before the wait. Therefore the requested strict first-arrival rule (and exact simultaneous-only tie break) is not established for that case. The buyer cancellation is also queued and processed asynchronously; it does not synchronously commit the outcome. These limitations must be resolved before treating this as a production implementation of the full contract.
