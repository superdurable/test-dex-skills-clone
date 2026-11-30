# Purchase order responses

One Dex Flow owns each purchase order. Placement creates a waiting order and sets its cutoff 48 elapsed hours later. A durable Dex Timer and a Channel wake the decision Step. Confirmation and buyer cancellation commit the decision directly when eligible. A decline is staged long enough to resolve a simultaneous confirmation. The deciding Step closes declined and cancelled orders, or routes confirmed orders to a separate, retryable fulfilment Step. The outcome and fulfilment number are stored in Dex Attributes and can be read after the Flow closes.

## Assumptions

- An order number identifies one order and is never reused. Keep closed Dex runs for as long as orders must remain readable. The controller uses the order number as its stable start identity, so repeating a placement returns the existing order with its original deadline.
- Arrival means admission by the Flow under its decision lock, using the worker clock in UTC epoch milliseconds. A confirmation and decline in the same millisecond tie. Otherwise the earlier eligible action wins. At the exact cutoff the deadline wins. A buyer cancellation wins immediately when no earlier supplier answer has claimed the order.
- This local controller binds to loopback and trusts its caller. The buyer places or cancels an order, the supplier confirms or declines, and either can read it. A note is required for a supplier response and may contain up to 500 Unicode code points.
- Fulfilment requests carry a stable `Idempotency-Key` per order. Exactly-once handoff across a lost service response or worker crash depends on the fulfilment service deduplicating by this key or the purchase order number. The supplied service contract documents neither guarantee. An exhausted handoff retains the confirmed decision and records a failed handoff.

## Run

Use Java 17+, Maven, and a running Dex Server. For a private development instance, use separate free ports and a fresh state directory, for example:

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .local/dex --open=false --connectors-mcp=false
```

In another terminal, build and start the worker and controller together. Export `DEX_TEST_SERVICES_URL` with the value provided by the service environment.

```sh
mvn clean package
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=8080 java -jar target/purchase-orders.jar
```

`DEX_SERVER_ADDRESS` defaults to `127.0.0.1:8801`, `PORT` defaults to `8080`, and `DEX_CACHE_DIR` defaults to `.local/cache`.

## HTTP controller

| Method | Path | Request | Result |
| --- | --- | --- | --- |
| POST | `/purchase-orders` | `{"purchase_order_number":"PO-1001"}` | 201 with the current state and a Location header |
| GET | `/purchase-orders/PO-1001` | | 200 with the current state |
| POST | `/purchase-orders/PO-1001/confirm` | `{"note":"Can ship this week"}` | 200 with the confirmed state |
| POST | `/purchase-orders/PO-1001/decline` | `{"note":"Out of stock"}` | 202 acknowledging receipt. Read the order for the final decision |
| POST | `/purchase-orders/PO-1001/cancel` | | 200 with the cancelled state |

Order numbers are 1–128 letters, digits, dots, underscores, or hyphens and start with a letter or digit. Unknown orders return 404. An action that loses returns 409 with the observed order state. GET returns `status` (`waiting`, `confirmed`, `declined`, or `cancelled`), `deadline`, and the decision fields once present. For confirmed orders, `fulfilment_status` is `pending`, `handed_off`, or `failed`. A successful handoff adds `fulfilment_number`.

To render the process graph locally:

```sh
dexcli visualize src/main/java/com/example/purchaseorders/PurchaseOrderFlow.java --json --open=false --out -
```
