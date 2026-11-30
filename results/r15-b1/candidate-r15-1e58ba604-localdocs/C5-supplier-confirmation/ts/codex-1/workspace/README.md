# Purchase orders

One Dex Flow owns each purchase order. Its starting Step waits on a durable 48-hour Timer. Supplier replies and buyer cancellations go through a locking RPC that shares the Timer's outcome lock. The RPC commits the decision and schedules the next Step together. Declined and cancelled orders close. A confirmed order is readable immediately and stays confirmed while a separate Step hands it to fulfilment. Reads use the committed Dex Attribute, including after the run closes.

The controller treats a validated request as received when it has read its complete body. It groups actions for the same order by controller clock millisecond and submits batches in that order. The Flow gives confirmation priority over decline within a millisecond. Buyer cancellation takes priority in a tie with a supplier reply. An action must reach Dex admission before the 48-hour cutoff, which is measured from Dex's recorded Flow start time. At the cutoff the deadline wins. Run one controller instance per task queue so that all actions for an order use the same clock and batching.

The fulfilment contract supplies no deduplication or lookup operation. The handoff uses a single synchronous Dex attempt to avoid blindly repeating a POST whose result may have been lost. An unsuccessful or uncertain handoff is visible on the confirmed order as `fulfilment.status: "needs_review"`. Review that case with the fulfilment service before resubmitting manually.

## Run

Use Node.js 22 or 24. Start or connect to a Dex Server and supply the fulfilment service URL from [SERVICES.md](SERVICES.md).

```sh
dexcli dev --dex-port 8801 --web-port 8802 --zd-data-dir .local/dex-state \
  --zd-config dex-server.yaml --connectors-mcp=false --open=false
```

In a second terminal, with `DEX_TEST_SERVICES_URL` set:

```sh
npm ci
npm run build
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=8080 npm start
```

The controller binds to loopback and assumes callers have already been authenticated and authorized. The included Dex Server configuration keeps closed orders readable for 36,500 days. Apply equivalent retention when supplying a different Dex Server. Pick unused ports and use a dedicated Dex state directory when starting another local server.

`npm run check` builds the TypeScript and validates the Flow definition with `dexcli visualize`.

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /purchase-orders` | `{"purchase_order_number":"PO-1001"}` | Starts the order and returns its state. Repeating the request returns the existing order. |
| `POST /purchase-orders/PO-1001/confirm` | `{"note":"Ships Monday"}` | Returns the authoritative order state. |
| `POST /purchase-orders/PO-1001/decline` | `{"note":"Out of stock"}` | Returns the authoritative order state. |
| `POST /purchase-orders/PO-1001/cancel` | Optional `{"note":"Sourced elsewhere"}` | Returns the authoritative order state. |
| `GET /purchase-orders/PO-1001` | | Reads the order state. |

Order numbers can contain ASCII letters, digits, dots, underscores and hyphens, up to 100 characters, starting with a letter or digit. Notes are trimmed and limited to 500 characters. Confirm and decline require nonempty notes. Unknown orders return 404. Repeating or losing an action returns the winning state without changing it.
