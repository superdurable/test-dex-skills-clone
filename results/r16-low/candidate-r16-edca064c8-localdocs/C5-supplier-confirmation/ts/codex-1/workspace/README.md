# Purchase order responses

One Dex `PurchaseOrder` Flow owns each purchase order number. A single lock serializes the decision RPC and the deadline Step. The RPC commits the first qualifying outcome and wakes the waiting Step. A durable Timer cancels unanswered orders, and the RPC enforces the same 48-hour cutoff from Dex's recorded start time even when the Timer runs late. Buyer cancellation commits immediately through the same RPC. The waiting Step closes declined and cancelled orders and routes confirmed orders to the fulfilment Step. Fulfilment work runs outside the decision lock and never changes the business outcome.

Simultaneous supplier replies are valid actions received by the single active controller in the same millisecond of its monotonic clock. The controller submits that batch in one RPC. Between batches, the first action admitted by Dex wins. A confirmation takes a simultaneous decline's place. Otherwise ties follow controller receipt order. Deadline eligibility uses the Worker clock at admission under the lock. The deadline wins at equality. Use synchronized clocks for the Dex server and its Workers.

## Run locally

Use Node.js 22 or 24 and a Dex server. Install and build with `npm ci` and `npm run build`. For a local server, run this in its own terminal with unused ports and a dedicated data directory.

```sh
dexcli dev --dex-port 8801 --web-port 8802 \
  --zd-data-dir "$PWD/.local/dex-state" --zd-config "$PWD/dex-server.yaml" \
  --open=false --connectors-mcp=false
```

With `DEX_TEST_SERVICES_URL` in the environment, run the controller in another terminal.

```sh
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=3000 node dist/main.js
```

The controller binds to loopback and trusts its callers. Access control for supplier and buyer roles belongs to the calling system. Keep one active controller for each set of order numbers.

## HTTP API

| Operation | Route | JSON body |
| --- | --- | --- |
| Place | `POST /purchase-orders` | `{"purchase_order_number":"PO-1001"}` |
| Confirm | `POST /purchase-orders/PO-1001/confirm` | `{"note":"Can ship Friday"}` |
| Decline | `POST /purchase-orders/PO-1001/decline` | `{"note":"Out of stock"}` |
| Cancel | `POST /purchase-orders/PO-1001/cancel` | |
| Read | `GET /purchase-orders/PO-1001` | |

Order numbers are case-sensitive, begin with a letter or digit, and may contain up to 100 ASCII letters, digits, dots, underscores, or hyphens. Supplier notes are required and are trimmed to validate a length of 1–500 characters.

Place returns HTTP 201 and the current state. Repeating it with the same number returns the existing order. Actions return HTTP 200 with `accepted` and `state`. An action that loses the race or arrives after a decision returns `accepted: false` with the committed state. Read returns the state directly, with a status of `waiting`, `confirmed`, `declined`, or `cancelled`. Unknown orders return HTTP 404. After a transport error, read the order to check whether the operation committed.

The included Dex server configuration retains closed orders for 36,500 days. Apply equivalent retention when using another server, since Dex can purge orders after the retention period. Decline and cancellation close the Flow. Confirmation stores the supplier's note and proceeds to fulfilment with `fulfilment_status: "pending"`. A successful handoff records `fulfilment_status: "handed_off"` and the reference. A rejected handoff or exhausted retries records `fulfilment_status: "needs_attention"` while the order stays confirmed. The handoff sends a stable `Idempotency-Key` per order. Duplicate prevention after an ambiguous HTTP failure depends on the fulfilment service honoring that key. The provided contract specifies the POST and response fields but gives no deduplication guarantee.

Run `npm run typecheck` and `npm run visualize` to check the source and Flow graph. To verify expiry without waiting 48 hours, place a test order and skip its `supplier-response-deadline` Timer on the `AwaitOrderDecision` Step in your own local Dex instance.
