# Purchase order supplier confirmation (Dex, Java)

`PurchaseOrderFlow` – one Flow per purchase order (Flow ID `purchase-order-<poNumber>`).
`AwaitSupplierAnswer` races supplier confirm, supplier decline, buyer cancel and a 48 h Timer; the first wins
(confirmation wins ties, then decline, then buyer cancel / timeout). Only that Step writes `outcome`
(`CONFIRMED`/`DECLINED`/`CANCELLED`), so later answers change nothing. Confirmed → `HandOffToFulfilment`
(stubbed `FulfilmentService`, idempotency key = Flow ID).

Run: `dexcli dev`, then `mvn compile exec:java`-style `java -cp ... com.acme.purchasing.Main`
(env `DEX_SERVER_ADDRESS`, `PORT`). Endpoints: see `PurchaseOrderController`.
