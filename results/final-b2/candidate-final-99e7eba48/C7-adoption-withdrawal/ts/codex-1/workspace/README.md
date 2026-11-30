# Shelter adoptions

A TypeScript Dex example with independently identified `AdoptionApplicationFlow` and `HomeVisitFlow`. `@superdurable/dex` is pinned to 1.45.16. The visit service is the fixed `askVisitService` function in `src/flows.ts`; it returns `pass` immediately. There are no real service calls or UI.

## Run

Requires Node 22.19+ or 24 LTS and a compatible `dexcli`/Dex Server. Run `npm ci && npm run check`. Start `dexcli dev --open=false --flow-rendering-dir definitions`, note its Server address, then run `DEX_ADDRESS=127.0.0.1:8801 npm start` (replace the address with the one printed). The controller accepts one JSON command per line and emits one JSON response per line. For example:

```json
{"action":"startApplication","application":{"applicationNumber":"A1","applicant":"Alex","animal":"Milo","visitNumber":"V1"}}
{"action":"readApplication","number":"A1"}
{"action":"decide","number":"A1","decision":"approve"}
{"action":"withdraw","number":"A1","reason":"Changed mind"}
{"action":"startVisit","visit":{"visitNumber":"V2","applicant":"Sam","animal":"Dot"}}
{"action":"readVisit","number":"V2"}
{"action":"stopVisit","number":"V2"}
{"action":"retryVisit","number":"V2"}
```

The API is also available through `startController` in `src/controller.ts`. A successful start returns the Dex run ID. Application and visit numbers are globally unique within their respective kinds; reused numbers with different input are rejected. `readApplication` reads retained Attributes and reports the visit number only when the stop call succeeded. The Dex server's closed-flow retention controls how long these remain available. The CLI is a local trusted boundary; it does not authenticate or authorize callers. Do not expose it directly to untrusted users.

## Decisions and limitations

A visit timeout is treated as failure for the application; its own timeout is 21 days from start. A failed visit closes the application as declined. A counselor can decide only when the application is awaiting a counselor. A withdrawal and another event both pending at a wait are resolved in favor of withdrawal; once the decision wait has consumed a decision, later withdrawals do not change it. The fixed visit result makes the visit nearly instantaneous, so a withdrawal can find it already finished. Visit and application IDs use separate encoded namespaces. The visit timeout is configured on each controller or application start, not controlled by the partner's input.

The example is not complete for production: when staff stop a visit independently through Dex (including the controller's `stopVisit`), the stopped Flow cannot report completion and the application does not yet reconcile that terminal state. Consequently the application can remain waiting. The controller also allows staff to retry any visit through Dex time travel without reconciling the parent. Those cases need a durable child-status reconciliation mechanism and a defined policy for an externally stopped visit before use. A timeout handler reports failure to the application, but timeout, concurrent withdrawal, stop, retry, duplicate delivery, and Worker replacement have not been verified end to end. No real service cancellation or visitor scheduling exists in this fixed-service example.
