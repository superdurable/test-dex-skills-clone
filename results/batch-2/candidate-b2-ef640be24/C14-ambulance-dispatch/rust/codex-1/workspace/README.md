# Ambulance dispatch demonstration

One `Incident` Flow owns each incident. Its stable ID is `incident-<hex-encoded incident number>`; reuse is rejected by Dex. The input is the incident number and free-text address. The controller starts the Flow and reads its retained Attribute; there are no subsequent human actions in this process. The fixed service functions stand in for geocoding, station selection, roster requests and dispatch.

The first successful geocoder cancels its sibling Steps. The station fan-out uses a partial Join for two replies, then cancels the remaining roster Steps. Each dispatch uses a deterministic reference made from the Flow ID and station ID, so retrying an uncertain dispatch uses the same reference. The sample dispatch function is fixed and has no external side effects. Location, provider and confirmed dispatches are stored in one bounded Attribute. Each Step is a separate commit; failures are retried by Dex, with geocoder retries bounded independently. No credentials, connectors, UI, or external store are used.

The fixed functions return immediately and do not model open remote requests. Dex cancellation is cooperative and cannot itself withdraw an already-open remote request. A real integration must implement prompt, idempotent provider cancellation/withdrawal and make its network calls interruptible, as well as use a dispatch service that enforces reference deduplication. Until then this is not suitable for real dispatch.

Run a local Dex Server, then `cargo run -- <server-address> <incident-number> '<address>'`. The controller waits for completion and prints state. Requires Rust 1.97 and Dex SDK 1.44.0. A caller must choose an incident number unique for the intended lifecycle.

If every geocoder exhausts its retries, the demonstration has no escalation path and the Flow remains open; an operational system must add an explicit all-providers-failed outcome. The fixed functions cannot exercise provider failure, timeout, withdrawal, or deduplication behavior.
