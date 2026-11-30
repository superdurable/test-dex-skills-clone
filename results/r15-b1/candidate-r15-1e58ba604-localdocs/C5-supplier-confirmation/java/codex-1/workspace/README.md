# Purchase order responses

One Dex Flow owns each purchase order. Placement creates a waiting order with a response deadline 48 hours later. A durable Dex Timer and a Channel wake the response Step. Supplier actions, buyer cancellation, and the response Step use the same Dex Attribute lock. A confirmation or buyer cancellation commits its outcome immediately when it wins. A first decline is held through its arrival second so a tied confirmation can win. Expiry commits cancellation if no timely response won. Only confirmed orders enter the fulfilment Step. Order status is available as soon as the decision commits, including while fulfilment is pending.

Supplier answers are simultaneous when the locked Dex handlers admit them in the same UTC second. The receipt clock is the Worker's UTC clock. A supplier answer admitted at the exact response deadline is late. Buyer cancellation takes effect immediately if no earlier action has claimed the order. A decline accepted for consideration may return a waiting state until the tie resolves. The controller is a trusted local boundary for use by the buyer and supplier applications, which are responsible for authenticating users and authorizing access to the order and action.

Dex stores the terminal order and its note as retained Attributes. The included server configuration retains closed orders for 100 years. Use the same retention setting on the Dex Server before starting orders. The purchase order number is unique within that business retention period.

Fulfilment calls use a stable Idempotency-Key per order. The fulfilment contract does not specify whether the service honors it. An uncertain network or Worker failure can therefore cause a repeat delivery. After a permanent rejection or exhausted retries, the order remains confirmed and the state exposes a failed handoff for reconciliation.

## Build and run

Requires Java 17, Maven, `dexcli`, and `jq` for the graph check. From the project directory:

```sh
mkdir -p target/fdg .local/java-tmp
dexcli visualize src/main/java/com/example/purchaseorders/PurchaseOrderFlow.java \
  --json --out target/fdg/PurchaseOrderFlow
jq -e '.valid == true' target/fdg/PurchaseOrderFlow.json
mvn -Dmaven.repo.local="$PWD/.local/m2" package dependency:build-classpath \
  -Dmdep.outputFile=target/classpath.txt
```

Set `DEX_TEST_SERVICES_URL` to the supplied service URL. Pick unused ports for Dex gRPC, Dex Web, and the controller. Replace the example ports below if they are in use. Keep the Dex data directory to retain orders between runs.

```sh
dexcli dev --open=false --connectors-mcp=false --dex-port 18801 --web-port 18802 \
  --zd-config dex-server.yaml --zd-data-dir "$PWD/.local/dex-data" \
  --server-log-folder "$PWD/.local/dex-logs" --flow-rendering-dir target/fdg &
DEX_PID=$!
printf 'dexcli %s\n' "$DEX_PID" >> .local/pids.log

DEX_ADDRESS=127.0.0.1:18801 PORT=18080 \
  java -Djava.io.tmpdir="$PWD/.local/java-tmp" \
  -cp "target/classes:$(cat target/classpath.txt)" com.example.purchaseorders.Main &
APP_PID=$!
printf 'application %s\n' "$APP_PID" >> .local/pids.log
```

The controller prints its listening address after the Worker registers. On shutdown, signal the recorded application PID, then the Dex CLI instance started above. The Dex CLI shuts down its child server.

## Controller API

Send JSON bodies with `Content-Type: application/json`.

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /purchase-orders` | `{"purchaseOrderNumber":"PO-1001"}` | `201` with the Flow ID, run ID, and waiting state |
| `GET /purchase-orders/PO-1001` | — | `200` with the current or final state, including after the Dex run closes |
| `POST /purchase-orders/PO-1001/confirm` | `{"note":"Ready to ship"}` | `200` with the action result and state |
| `POST /purchase-orders/PO-1001/decline` | `{"note":"Out of stock"}` | `202` when accepted for consideration, otherwise `200` |
| `POST /purchase-orders/PO-1001/cancel` | — | `200` with the action result and state |

Action replies contain `accepted` and `order`. A late or losing action has `accepted: false`. A `202` decline is provisional because a tied confirmation can still win. A repeated placement returns `409` and an unknown order returns `404`. Notes must contain 1 to 500 characters after trimming. Order numbers contain 1 to 80 ASCII letters, digits, dots, underscores, or hyphens and start with a letter or digit.
