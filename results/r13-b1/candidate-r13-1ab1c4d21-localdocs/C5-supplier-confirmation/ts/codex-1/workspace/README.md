# Purchase order process

One Dex Flow owns each purchase order, keyed by its unique order number. The
48-hour deadline starts at placement, timestamped by the controller when it
submits the order to Dex. An awaiting Step races a
durable deadline Timer against a Channel wake-up. Supplier responses and buyer
cancellation enter through an RPC. The RPC and the deciding Steps share one
Attribute lock, and all external work runs outside the lock.

The trusted Worker clock timestamps actions at admission, with millisecond
precision. Earlier actions win. A decline stays provisional until its
millisecond ends so a confirmation admitted in the same millisecond can win.
A cancellation can decide immediately when no answer has been admitted.
The deadline wins at its exact cutoff. Only the winning supplier note is kept.

The outcome commits before any service call. The finalization Step archives the
decision in local SQLite for reads after Dex retention expires. It closes
declined and cancelled orders and routes confirmed orders to a separate
fulfilment Step. The fulfilment Step records the service's receipt before
closing. It sends a stable idempotency key with each attempt and reuses receipts
already stored locally. SERVICES.md gives no provider-side deduplication
guarantee, so a lost acknowledgement before the receipt is stored can result
in a repeated POST.

## Run the controller

Use Node.js 22.13+ or 24 and a running Dex Server. Install and build with
`npm ci` and `npm run build`. Start the controller with these settings.

| Variable | Value |
| --- | --- |
| `DEX_TEST_SERVICES_URL` | Required base URL of the supplied fulfilment service |
| `DEX_FLOW_SERVICE_ADDRESS` | Dex gRPC address, defaults to `127.0.0.1:8801` |
| `PORT` | Loopback HTTP port, defaults to `3000`. Use `0` to select a free port |
| `PURCHASE_ORDER_DATA_DIR` | Durable local directory for the outcome archive and SDK cache, defaults to `.purchase-orders` |

Run `npm start` and use the controller address it prints. Keep the same
durable data directory across restarts. The controller assumes trusted callers
on loopback, with buyer and supplier access enforced by the calling system.
Use `npm run check` to compile and validate the Dex Flow graph with `dexcli`.

## Controller API

URL-encode order numbers in paths. A purchase order number identifies one
order for its lifetime. Repeating placement with that number returns the
existing order.

| Method and path | JSON body | Successful response |
| --- | --- | --- |
| `POST /purchase-orders` | `{"purchase_order_number":"PO-1001"}` | `201` and the order |
| `GET /purchase-orders/PO-1001` | | `200` and the order |
| `POST /purchase-orders/PO-1001/confirm` | `{"note":"Ready to ship"}` | `200` and the action result |
| `POST /purchase-orders/PO-1001/decline` | `{"note":"Out of stock"}` | `202` and the action result |
| `POST /purchase-orders/PO-1001/cancel` | | `200` and the action result |

The order includes its number and status, plus its winning note, cancellation
reason, or fulfilment number when available. An action result has `accepted`
and `order` fields. A decline accepted for arbitration can briefly return a
waiting order. A late action returns `409` with `accepted: false` and the
current order. Missing orders return `404`. A supplier note must contain
1 to 500 characters after trimming.
