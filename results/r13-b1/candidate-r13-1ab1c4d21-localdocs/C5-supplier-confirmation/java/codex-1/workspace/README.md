# Purchase order responses

Each purchase order number identifies one Dex Flow. The Flow waits for a supplier response or a buyer cancellation until 48 hours after Dex starts it. One lock serializes changes to the decision. A durable timer closes unanswered orders. Confirmation commits the outcome before the fulfilment Step makes its HTTP call. Decline and cancellation complete the Flow directly. The controller reads the retained decision and any fulfilment receipt from Dex.

Supplier responses are ordered by admission under the Dex decision lock, using 100 ms UTC intervals. Two supplier responses admitted during the same interval count as simultaneous. A decline is held until the end of its interval (or the deadline, if sooner) to give confirmation priority. A buyer cancellation takes effect immediately when no supplier response has already been admitted. The deadline wins over actions admitted at or after it.

## Run locally

Build with JDK 17 or later and Maven.

```sh
mvn package dependency:build-classpath -Dmdep.outputFile=target/classpath
DEX_ADDRESS=127.0.0.1:8801 HTTP_PORT=8080 \
  java -cp "target/classes:$(cat target/classpath)" orders.Application
```

Use the address of a running Dex Server for `DEX_ADDRESS`. Export the provided `DEX_TEST_SERVICES_URL` before starting the application. The controller binds to loopback by default. `HTTP_BIND_ADDRESS` and `DEX_CACHE_DIR` are optional. Preserve the Dex Server state directory and retain closed runs for as long as orders must be readable.

## HTTP controller

| Method and path | JSON body | Successful response |
| --- | --- | --- |
| `POST /purchase-orders` | `{"purchase_order_number":"PO-1001"}` | `201` with order state |
| `GET /purchase-orders/PO-1001` | | `200` with order state |
| `POST /purchase-orders/PO-1001/confirm` | `{"note":"Stock reserved"}` | `200` with the confirmed order |
| `POST /purchase-orders/PO-1001/decline` | `{"note":"Out of stock"}` | `202` with the current order state |
| `POST /purchase-orders/PO-1001/cancel` | | `200` with the cancelled order |

Action responses contain `accepted` and `order`. An action that missed the decision returns `409` with the current state. A decline is provisional until arbitration finishes. Read the order for its final state. The state reports `WAITING`, `CONFIRMED`, `DECLINED`, or `CANCELLED`, with a reason, the winning supplier's note when applicable, and the fulfilment number once received. A duplicate order number returns `409`, and an unknown order returns `404`.

Order numbers must be 1–128 characters and start with a letter or digit. Dots, underscores, and hyphens are allowed after the first character. Supplier notes must contain 1–500 characters. The controller assumes a trusted caller or an upstream service that authenticates buyers and suppliers.

Fulfilment retries use an `Idempotency-Key` equal to the order number. Safe repetition after an ambiguous HTTP failure depends on the fulfilment service honoring that key or deduplicating the purchase order number. The supplied service contract does not specify either guarantee. The confirmed outcome stays readable while Dex retries or if those retries are exhausted.

To exercise the deadline without waiting 48 hours, use Dex's timer-skip command on a test order that is waiting.

```sh
dexcli flow skip-timer PO-1001 --server 127.0.0.1:8801 \
  --step-type AwaitSupplierResponse --condition-id response-deadline --yes
```
