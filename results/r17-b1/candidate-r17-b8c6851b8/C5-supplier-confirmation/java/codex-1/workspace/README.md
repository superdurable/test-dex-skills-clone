# Purchase orders

One Dex Flow owns each purchase order. The start timestamp sets the deadline at 48 elapsed hours. A durable Timer closes an unanswered order. Supplier responses, buyer cancellation, and Timer execution share a Dex lock. The lock covers only adjudication. A confirmed order is handed off in a separate retryable Step. A declined or cancelled order is closed without a service call.

A response arrives when its locked RPC admits it, using the worker's UTC clock at millisecond precision. A confirmation and decline admitted in the same millisecond resolve to confirmation. The earliest admitted response otherwise wins. Dex Timers use whole seconds, so a decline has a one-second settlement wait. A buyer can cancel immediately while the window is open and no earlier answer has reserved the decision. At the exact deadline, expiry wins. Register workers with synchronized clocks.

After adjudication and any required handoff, the Dex Flow has no active Steps. Its business outcome is final. The Flow remains as a record so the outcome stays readable and the number stays reserved beyond Dex's completed-run retention.

## Run

Requires Java 17 or later, Maven, and a reachable Dex Server. The Maven manifest pins the released Dex Java SDK and JSON dependency. The worker and controller run in one process. Set `DEX_TEST_SERVICES_URL` to the supplied fulfilment base URL before starting.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801            # point to your Dex Server
mvn compile exec:java
```

The controller binds to `127.0.0.1:8080` by default. Set `HTTP_BIND_ADDRESS` or `PORT` to change it. The shared worker/client cache defaults to `.dex-cache`. Set `DEX_BLOB_CACHE_DIR` to use another directory. The released SDK extracts its native cache library to the Java temp directory. Where the system temp directory is unwritable, run Maven with `MAVEN_OPTS="-Djava.io.tmpdir=$PWD/target/tmp"` after creating `target/tmp`.

## Controller

The controller assumes callers are trusted. Buyer and supplier identity checks belong to the caller's access layer.

| Method and path | JSON body | Result |
| --- | --- | --- |
| `POST /purchase-orders` | `{"purchase_order_number":"PO-1001"}` | 201 with the order number and Dex run ID. Repeating the request returns the same run. |
| `GET /purchase-orders/PO-1001` | | Current state, including final status, note, decision reason and fulfilment receipt when available. |
| `POST /purchase-orders/PO-1001/confirm` | `{"note":"In stock"}` | 200 when the confirmation decides. |
| `POST /purchase-orders/PO-1001/decline` | `{"note":"Out of stock"}` | 202 when the decline is received. Read the final state with GET. |
| `POST /purchase-orders/PO-1001/cancel` | | 200 when buyer cancellation decides. |

An action against an expired or decided order returns 409 with its current state. Unknown orders return 404. Supplier notes must contain 1 to 500 characters, with at least one non-whitespace character.

A confirmed order always reads as `CONFIRMED`. Its fulfilment status reports `pending`, `handed_off`, `failed` for a permanent rejection, or `unverified` when retries end without a validated receipt. Retries send the same `Idempotency-Key` for a given run. The supplied contract leaves deduplication unspecified, so a lost response or worker result can cause a repeated POST.
