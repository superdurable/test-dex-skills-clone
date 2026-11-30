# Purchase order response

One Dex Flow owns each purchase order. It records the order, then races confirmation, decline, buyer cancellation and a 48-hour durable timer in one wait. The first ready condition decides; confirmation precedes decline in the wait, so Dex gives it priority when both channels are ready together. The selected outcome and note are stored in a durable Attribute before the fulfilment or closure Step. Late messages cannot change it. Confirmed orders call the fixed `fulfilOrder` function; declined and cancelled orders call the fixed `closeOrder` function. These functions simulate successful service calls and have no real external effect.

## Timing and assumptions

- A purchase order is considered placed when the controller accepts its start request. The SDK's duration timer begins when Dex registers the waiting Step, after the initial record Step runs. Consequently a delayed or unavailable Worker can make cancellation occur more than 48 hours after placement. The released TypeScript SDK exposes only duration timers, so this implementation does **not** guarantee the requested exact placement-relative deadline during such delays. This is a material limitation requiring a supported absolute deadline or another authoritative deadline mechanism before production use.
- Dex chooses the first declared ready channel when multiple channels are ready in the same evaluation. Confirmation has priority over decline, and decline over buyer cancellation. The specification does not specify ties involving buyer cancellation or the timer; those ties use Dex's ordering. An action response means queued, not that it won; read the order for the result.
- Buyer cancellation requires a note, as do supplier responses. Notes are limited to 500 characters. Identical start requests attach to the existing run; a different request with the same order ID conflicts. Order IDs are permanently reserved while the run is retained.
- The controller is a local, trusted example. It has no authentication or role enforcement. A real integration must authenticate suppliers and buyers and authorize each action at its boundary. Dex retains the result only for the server's configured retention period.
- No Connector is needed: the user requested fixed service functions. For a real integration use idempotent services and reconcile uncertain results using the stable keys supplied by the Steps.

## Run

Use Node 22 or 24, Dex CLI 1.48.0, and the released SDK in the lockfile. From this directory:

```sh
npm ci
npm run check
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data --dex-port 8805 --web-port 8806
```

In another terminal run `npm start`. Set `DEX_SERVER` if the CLI chose another port and optionally `PORT` or `DEX_CACHE`. The controller binds to loopback. Dex Web is normally at http://127.0.0.1:8806. The local stack is for development, not a deployed service.

```sh
curl -X POST localhost:3000/orders -H 'content-type: application/json' -d '{"orderId":"PO-42","supplierId":"supplier-1","goods":"bolts"}'
curl -X POST localhost:3000/orders/PO-42/confirm -H 'content-type: application/json' -d '{"note":"Accepted"}'
curl localhost:3000/orders/PO-42
```

Use `POST /orders/{orderId}/decline` or `/cancel` with the same note shape for the other actions. GET returns `waiting` while no outcome is committed and otherwise the final outcome. An immediate GET after a start or action may still show waiting because the Worker processes it asynchronously. After completion, late actions return 409; an action accepted while the winning decision is being processed may still lose.

For a development expiry exercise, keep the business timer at 48 hours and skip it using `dexcli flow skip-timer FLOW_ID --server 127.0.0.1:8805 --step-type AwaitSupplierResponse --condition-id supplier-deadline --yes`. The Flow ID is returned by the start call. Do not skip timers on real orders.
