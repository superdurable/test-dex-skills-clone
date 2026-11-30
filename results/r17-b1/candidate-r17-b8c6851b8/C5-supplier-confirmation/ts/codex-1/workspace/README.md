# Purchase order workflow

One Dex Flow owns each purchase order from placement through fulfilment or closure. A durable Timer ends the 48-hour reply window. A locked Dex RPC records the winning action and advances the Flow in the same commit. It checks the deadline even if the Timer has yet to run. Confirmed orders go to the fulfilment endpoint in [SERVICES.md](SERVICES.md). The Flow archives the final outcome in SQLite before it closes, so the controller can read it after Dex purges the run.

## Run locally

Use Node.js 22.13 or later on the 22.x line, or Node.js 24.x. Run `npm ci` and `npm run build`. With a Dex Server running and `DEX_TEST_SERVICES_URL` set to the provided service base URL, run:

```bash
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

The controller listens on loopback. `DEX_SERVER_ADDRESS` and `PORT` default to the values shown. `ORDER_ARCHIVE_PATH` defaults to `.dex-local/orders.sqlite`. Keep that database on a persistent volume to preserve the outcome history across restarts. The Worker and controller run in the same process. `npm run check` builds the application and validates the Flow graph when `dexcli` is installed.

## HTTP controller

Send JSON with `Content-Type: application/json` for requests with a body. URL-encode the order number in paths.

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /purchase-orders` | `{"purchase_order_number":"PO-1001"}` | `202` with the order number. Reusing the same number returns the existing order identity. |
| `POST /purchase-orders/{number}/confirm` | `{"note":"Can supply all items"}` | `200` with `accepted` and `status`. |
| `POST /purchase-orders/{number}/decline` | `{"note":"Items are out of stock"}` | `200` with `accepted` and `status`. |
| `POST /purchase-orders/{number}/cancel` | | `200` with `accepted` and `status`. |
| `GET /purchase-orders/{number}` | | `200` with `waiting`, `confirmed`, `declined`, or `cancelled`, plus the timestamps and applicable outcome details. |

An action that loses the race or arrives after the outcome returns `accepted: false` and the winning status. Unknown orders return `404`. The read includes the winning supplier note or the cancellation reason. For confirmed orders, `fulfilment.status` is `pending`, `handed_off` with a fulfilment number, or `unverified`. Timestamp fields ending in `_ms` are Unix milliseconds.

## Assumptions

- The purchase order number is unique to one placement. Supplier notes are trimmed and must contain 1 to 500 characters.
- A single controller groups replies for an order validated in the same millisecond and sends the group to Dex together. Confirmation wins a supplier tie. Buyer cancellation wins a tie when it was first in that group. The deadline is exclusive and applies when the group is admitted by Dex. The Timer wakes at whole-second resolution.
- The local controller trusts its callers. The confirm and decline routes are supplier actions, and the placement and cancellation routes are buyer actions. Both can use the read route.
- The service contract does not guarantee deduplication or offer a lookup to reconcile an ambiguous POST. The handoff Step makes one attempt. An unverified handoff keeps the business outcome `confirmed` and closes the Dex run as failed for investigation.
