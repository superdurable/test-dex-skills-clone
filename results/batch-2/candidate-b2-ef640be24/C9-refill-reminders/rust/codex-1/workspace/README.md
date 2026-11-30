# Prescription reminders

One `PrescriptionFlow` owns one prescription fill. The controller starts it, invokes the end RPC for a refill or STOP, and reads its durable state; it is a newline-delimited JSON command line, not a UI. The SMS function is deliberately a fixed-success placeholder. No external services are contacted by it.

## Run

Install Rust, Cargo and a compatible `dexcli`. In one terminal run:

```sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another, run `cargo run --locked` (set `DEX_ADDRESS` if the server chose a different address). Send one JSON object per line:

```json
{"action":"start","id":"fill-123","phone":"+15550000000","chosen_time":"2026-12-01 09:00 Europe/Berlin"}
{"action":"state","id":"fill-123"}
{"action":"refill","id":"fill-123"}
{"action":"stop","id":"fill-123"}
```

Use a unique fill ID for each new prescription fill. Start identity is derived from the ID; the request ID hashes the complete request, and reuse is disallowed. Read state after initialization; a null state means the first Step has not committed yet. `ended_by` is `Refilled` or `Stop`; the first accepted end action wins. Closed state remains readable until Dex purges it. Late RPCs may return a closed-flow error. A lock conflict means the action was not accepted: retry it, including after a timeout with an unknown outcome. The controller reports errors to its caller and does not pretend that an unsuccessful action ended reminders.

Run `./check.sh` for the source gate. The lockfile pins dex-protocol 1.44.0 because 1.45.8 is incompatible with dex-sdk 1.44.0 despite its semver range.

## Design and boundaries

`Initialize` interprets the text in the Flow and records whether it was unreadable. The accepted format is `YYYY-MM-DD HH:MM` plus an IANA zone. Invalid dates, unknown zones, and daylight-saving gaps or ambiguous repeated local times are unreadable; they send immediately. A past valid time also sends immediately. The initial timer uses the difference from Dex's first-attempt timestamp; subsequent durable timers wait 72 hours after each committed send and timer registration. Worker scheduling and retries may make delivery late; intervals are elapsed time, not repeated local wall-clock times.

Both end actions acquire the same state lock as the send Step. A committed end is checked before every new send; its channel wakes the waiting Step. RPC lock conflicts must be retried. The SMS reference is the stable Flow ID plus the next persisted count, so a retried attempt uses the same reference. The count increases only when the gateway call returns success and the Dex commit succeeds. The placeholder always returns success; a real gateway must deduplicate that reference for at least the life of all retries and provide bounded calls and a way to reconcile unknown outcomes. No real gateway, external identity system, or credentials are configured.

**Delivery limitation:** Dex cannot retract or fence a gateway call already in flight, and an outside refill or STOP may occur before its RPC is accepted. Thus this implementation cannot guarantee that no SMS goes out after the real-world event. The lock serializes a successful end RPC with send attempts only; it may reject an RPC while a send is in progress. Strict real-world cutoff requires the SMS gateway and the authoritative refill/STOP ingestion to share an atomic suppression/fencing mechanism at the point of sending. A timeout followed by an end action can also leave the exact sent count unknown unless the gateway supports querying the idempotency reference. These requirements cannot be supplied by the stated deduplication interface alone. The fixed stub does not simulate timeouts or prove gateway guarantees.

The worker and controller are a local demonstration. A production boundary must authenticate pharmacists and the sources of refill/STOP, handle retries and uncertain outcomes, and operate Dex with suitable persistence and retention. No custom UI or connector is used because the requested services are fixed-result functions.
