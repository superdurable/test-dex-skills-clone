# Purchase-order response process

Java 17+ and Maven; released `io.superdurable:dex-sdk:1.44.0`, with `dexcli` 1.48.0. One Dex Flow per purchase order. The start input is the purchase-order ID. Its stable Flow ID is `purchase-order-<ID>`; reuse is disallowed. Supply the same request ID for a retry of the same start. The controller is a trusted local boundary, with no authentication or role enforcement; a real service must authenticate and authorize buyers and suppliers before calling it. There is no UI or real service call. `FixedServices` supplies the fixed fulfilment and closure results. Each receives an idempotency key; production replacements must actually enforce it, use bounded calls, and reconcile unknown outcomes.

The first Step races confirmation, decline, buyer cancellation, and a durable 48-hour timer. Its committed `outcome` Attribute is the authoritative read after completion as well as while the Flow is active. Confirmation routes to fulfilment; decline and cancellation route to closure. Only the waiting Step consumes these channels, so later submissions cannot alter its selected outcome. RPC success means submitted, not selected: read the outcome to learn the result. Submissions to a closed Flow are rejected. A missing outcome means `waiting`; reads are retained only as long as the Dex Server retains the run. Notes and cancellation reasons must be nonblank and at most 500 characters.

**Ordering limitation:** Dex `AnyOf` selects among conditions that are ready together by condition priority, not by an exposed event timestamp. Confirmation precedes decline, then buyer cancellation; a ready Timer takes precedence over all channels. This implements the requested confirmation tie preference, but cannot establish strict chronological first-arrival ordering when multiple events have become ready before Dex resolves the wait (including during scheduling delays). In that situation an earlier decline can lose to a later confirmation, and an earlier answer can lose to the timer. Also, the 48-hour timer starts when Dex applies the Step's wait, not at the instant the start request is accepted. Therefore this implementation does **not** guarantee the requested exact first-arrival and 48-hours-from-placement semantics. Those guarantees need a supported durable, authoritative ordering/deadline mechanism at the admission boundary. Do not use this implementation where those distinctions are material.

Assumptions: the order is placed when its Flow is started; buyer cancellation has lower priority than supplier answers if conditions are simultaneously ready; the timer wins at its boundary; a buyer provides a cancellation reason; and no order ID is reused. The business outcome is recorded before the fixed downstream function runs, so it can be read while that Step is still running.

## Run

```sh
./verify.sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .tmp/dex-data
# In another terminal, use the Dex Server address printed above:
MAVEN_OPTS="-Djava.io.tmpdir=$(pwd)/.tmp --enable-native-access=ALL-UNNAMED" mvn -Dmaven.repo.local="$(pwd)/.tmp/m2" -q exec:java -Dexec.args=127.0.0.1:8801
```

The controller reads one command per line:

```text
start PO-123 request-123
confirm PO-123 We can supply it
read PO-123
start PO-124 request-124
decline PO-124 Out of stock
start PO-125 request-125
cancel PO-125 Sourcing elsewhere
quit
```

For a development-only deadline check, retain the real 48-hour duration and skip the pending timer:

```sh
dexcli flow skip-timer purchase-order-PO-125 --server 127.0.0.1:8801 --step-type AwaitSupplierResponse --condition-id supplier-deadline --yes
```

Use an order still waiting for this command. Dex Web and the server use the ports printed by `dexcli dev`. The graph is generated from source by `verify.sh`. The local controller must stay running to serve Worker tasks. For a production deployment, configure retention, authentication, operational recovery, and compatible Worker rollout; the fixed functions are intentionally not integrations.
