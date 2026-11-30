# Prescription refill reminders

One Dex Flow owns each prescription fill. The caller supplies a unique fill ID. A later fill of the same prescription uses a new ID. The worker parses the first reminder time and stores the schedule. Each reminder waits on a durable timer or a stop signal. The typed end RPC records the first accepted reason and wakes the waiter. The send attempt and end RPC share a lock, which orders gateway submission against the stop decision.

The gateway reference is derived from the fill ID and reminder number. A successful send commits the count and next deadline together. Gateway retries reuse the reference. Each attempt has bounded HTTP timeouts, and extended retry delays are durable timers that a stop can interrupt. A stopped Flow has no scheduled work and retains its record in Dex for future reads and to prevent reuse of the fill ID.

The controller and worker use the released Rust SDK directly. The worker makes JSON HTTP requests to the SMS gateway specified in SERVICES.md.

## Run

Use Rust 1.97 or later and a compatible Dex Server. The application pins the released `dex-sdk` crate at 1.45.8. Build with `cargo build --locked`.

In both terminals, set `DEX_SERVER_ADDRESS` to your Dex Server's gRPC address. The default is `127.0.0.1:8801`. In the worker terminal, set `DEX_TEST_SERVICES_URL` to the supplied SMS gateway base URL.

```sh
./target/debug/refill-reminders worker
```

Wait for the registration message. In the controller terminal, substitute your fill ID, number, and reminder time.

```sh
./target/debug/refill-reminders start fill-123 +15550101000 '2026-12-01 09:00 Europe/Berlin'
./target/debug/refill-reminders status fill-123
./target/debug/refill-reminders refill fill-123
./target/debug/refill-reminders stop fill-123
```

Use `refill` to report that the prescription was refilled and `stop` to report a patient's STOP reply. Both commands return the recorded end reason. The first accepted action wins. `status` returns JSON with the end reason, unreadable-time flag, confirmed send count and next reminder deadline in UTC. A retry of an identical start returns the same run. Starting the same fill with different input is rejected.

## Scheduling and delivery

- Times use IANA zone names. Malformed times, unknown zones, and ambiguous or nonexistent daylight-saving times are unreadable and become due immediately. Valid times that have already passed are also due immediately.
- The cadence is 72 elapsed hours from the last confirmed submission attempt. During an outage, the worker retries the current occurrence with capped backoff. Once it reaches the gateway, the usual cadence resumes.
- The send count includes accepted submissions, including the gateway's documented timeout-after-apply response. This API reports submission, so the count does not represent handset delivery. A transport failure without a definitive gateway response can leave the last submission unconfirmed if reminders end before a retry. The controller exposes this as `delivery_confirmation_pending`.
- A stop competes with a send under a Dex lock. If an SMS submission already holds the lock, the controller retries the end request while that bounded gateway operation resolves. Once the end reason commits, later attempts cannot submit an SMS.
- Run the controller from a trusted operator or integration environment. The fill ID must uniquely identify the fill across the pharmacy chain.

## Source checks

With `dexcli`, Rustfmt, Clippy, and Python 3 on PATH, run `./check.sh`. The graph is written under `target/fdg`.
