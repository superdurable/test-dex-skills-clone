# Water meter Dex prototype

This is an **incomplete prototype**, not a safe gateway implementation. It uses Go and released Dex SDK packages, a per-meter Flow with a FIFO Channel, and an atomic complete-if-empty decision. The two service functions return fixed success. The progress count is per Flow run, not a lifetime consumption total.

Run locally:

```
dexcli visualize flow.go --schema-version 2.0 --json --out definitions/meter
dexcli dev --open=false --flow-rendering-dir definitions --dex-port 18801 --web-port 18802 --zd-data-dir .dex-data --connectors-mcp=false
DEX_ADDRESS=127.0.0.1:18801 go run .
curl -X POST localhost:8080/reading -H 'Content-Type: application/json' -d '{"meter_id":"meter-1","sequence":1,"volume":12.5}'
curl 'localhost:8080/state?meter_id=meter-1'
```

The controller holds each POST until its sequence appears in the Flow's progress. On a completed Flow with no matching confirmation it tries again; the gateway must retry a failed or timed-out POST with the same reading. Meter IDs and sequence numbers are assumed stable, and a sequence must always identify the same volume for a meter.

## Unresolved correctness gaps

* The prototype does not serialize concurrent submissions in the gateway's arrival order. A single FIFO channel orders committed publications, but concurrent HTTP calls can commit in a different order. It also does not persist an ordering authority across controller restarts. This violates the requested ordering guarantee.
* Confirmation stores only the last completed sequence. If a later reading finishes before an earlier request reads progress, the earlier request can miss its confirmation and re-submit. If a new run supersedes the previous one, the prior run's confirmation is no longer available through this read. A durable per-reading receipt and reconciliation protocol is needed.
* Dex documents that a publication may commit while a Flow is closing after the empty check and never be consumed (superdurable/dex#2230). The retry loop is an illustrative mitigation, but the preceding receipt and ordering gaps mean it does not prove loss-free acceptance under concurrent load or failures.
* The fixed services have no real state. A real consumption call must use the meter ID and sequence as its idempotency reference; the leak check also needs a stable idempotency key or a reconciliation strategy. There is no real-provider verification.
* The controller accepts requests only while it is running, waits for processing before acknowledging, and has no durable ingress queue of its own. It relies on gateway retries after errors and does not meet the requested unconditional acceptance contract.

Do not deploy this prototype until those gaps are resolved and exercised against a real Dex Server with concurrent arrival, close-race, duplicate-delivery, and restart scenarios.
