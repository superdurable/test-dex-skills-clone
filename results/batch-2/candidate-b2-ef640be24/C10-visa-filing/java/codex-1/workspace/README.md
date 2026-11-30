# Visa application Dex example

Java 17+, Maven, Dex Java SDK 1.45.2, and Dex CLI 1.48.0. The portal and notifications are fixed local functions in `FixedServices`; they perform no network calls. The supplied lookup always returns `approved`, so the demo exercises only that outcome. Replace the functions with other fixed results to explore other outcomes.

Start a local server and Dex Web:

```sh
mkdir -p definitions
dexcli visualize src/main/java/visa/VisaApplication.java --schema-version 2.0 --json --out definitions/visa
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal, run the Worker and demonstration controller:

```sh
mvn compile exec:java -Dexec.mainClass=visa.Main
```

On hosts where the default Java temporary directory is not writable, add `JAVA_TOOL_OPTIONS=-Djava.io.tmpdir=/tmp`. `Main` starts an application, waits for approval, picks a slot, reads the completed state, and shuts down. `VisaController` exposes `start`, `choosePickup`, `read`, and `nextCheckChange`. A consumer can read the current status from `read` and consume the stream using resume tokens; after a disconnection it must read the current status again. Streams are best effort, so the snapshot is authoritative.

Each application number has a stable Flow ID; the request hash includes all fields, and the ID reuse policy forbids another application from reusing it. The fixed submission receives that Flow ID as its idempotency reference. The Flow stores the case number and current check status in Attributes. A three-day Timer escalates an unfinished check, and the start options set a 14-day Flow timeout handler. The pickup command is accepted only after an observed approval. Stub notification and withdrawal functions deliberately do nothing.

This is a prototype, not a production-ready consular integration. It has only been exercised on the immediate-approval path; submission exhaustion, overdue, refusal, timeout, retry, and race paths have not been verified against a server. Long polling retries are currently limited to five failures; exhausting them fails the Flow instead of keeping it active through its deadlines. Real integrations must address this, supply bounded and idempotent operations, reconcile an uncertain submission by its reference before withdrawal, secure all access (including the internal `recordCheckObservation` RPC), and verify the deadline and failure paths before use.

A lookup-only portal cannot reveal status changes that occur and disappear between lookups, or report a change at the instant it happens. Stream delivery is also best effort. Thus this example reports observed changes but cannot guarantee delivery of every actual change; the portal would need a reliable change feed or history to meet that requirement.
