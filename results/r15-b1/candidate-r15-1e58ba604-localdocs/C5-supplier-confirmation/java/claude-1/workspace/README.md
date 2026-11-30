# Purchase-order supplier answer (Dex, Java)

Run (own Dex dev server, PIDs recorded in `.dex/*.pid`):

    dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .dex/state --server-log-folder .dex/logs --connectors-mcp=false --open=false &
    mvn -q package dependency:copy-dependencies -DoutputDirectory=target/lib
    DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=18900 java -cp "target/classes:target/lib/*" com.acme.po.Main

Needs `DEX_TEST_SERVICES_URL`. Optional `PO_SUPPLIER_WINDOW_SECONDS` shortens the 48h window (testing only).

Controller: `POST /purchase-orders {"purchaseOrderNumber"}`, `POST /purchase-orders/{n}/confirm|decline|cancel {"note"}`,
`POST /purchase-orders/{n}/expire-deadline` (skips the 48h Timer, for tests), `GET /purchase-orders/{n}` (outcome pending|confirmed|declined|cancelled, reason supplier|buyer|timeout, note, fulfilmentNumber).

Design: one Flow per PO (Flow ID = PO number). Step `AwaitAnswer` waits AnyOf(confirm, decline, buyer-cancel, 48h Timer). The
answer RPCs are transactional and share the `window-closed` lock with the deciding Execute, so the first decision closes the window;
later answers get 409 with the final outcome. Confirmed -> Step `HandOffToFulfilment`; others close. Outcome lives in Attributes and stays readable after close.

Assumptions: ties (confirm and decline both admitted before the decision) -> confirm wins, then decline, then buyer cancel; an
answer admitted before the Timer's decision commits still counts; buyer cancel is an immediate decision with outcome `cancelled` (reason `buyer`);
the fulfilment call is keyed by PO number and retried by Dex on failure; "confirmed" is the outcome as soon as the supplier confirms, `fulfilmentNumber` appears after handoff.
