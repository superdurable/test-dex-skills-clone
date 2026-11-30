# Prescription refill reminders

One Dex Flow owns each dispensing event. The start action converts the pharmacy's local timestamp into a UTC deadline and stores the result with the initial status. ScheduleReminder waits on a durable Dex Timer, then records the reminder number that is about to be dispatched. SendReminder posts one SMS with a reference derived from the fill ID and reminder number. Its commit confirms the delivery count and sets the next deadline. RetryReminder gives failed attempts a durable delay before the next attempt uses the same reference.

Refill and STOP call the same typed RPC with different reasons. The RPC takes the same Dex lock as a send attempt. It records the first reason and cancels any remaining reminder Steps in one commit. A send that already has the lock can finish its bounded attempt. Each retry acquires a fresh lock and rechecks the stop reason.

The stopped record stays in Dex with no active Steps or timers. This preserves the status and prevents a repeated fill event from recreating reminders under the same fill ID.

## Run

Use Rust 1.97 or newer and a compatible Dex Server. Local verification used `dexcli` 1.48.1 and the released `dex-sdk` 1.45.9. Build from this directory with `cargo build --locked`. All runtime crates are declared in `Cargo.toml`, and Cargo can also install the CLI with `cargo install --path . --locked`.

Set `DEX_ADDRESS` to your Dex server's gRPC address. It defaults to `127.0.0.1:8801` and can also be set with `--dex-address`. Set `DEX_TEST_SERVICES_URL` to the supplied service base URL in the Worker and controller environments. Start the Worker from this directory after Dex reports ready.

```sh
target/debug/refill-reminders worker
```

Run controller commands against the same Dex address. Use an ID unique to the dispensing event across all partner pharmacies. The caller supplies that same ID with a refill event or a STOP reply.

```sh
target/debug/refill-reminders start store42-fill123 +12025550100 '2026-12-01 09:00 Europe/Berlin'
target/debug/refill-reminders status store42-fill123
target/debug/refill-reminders refill store42-fill123

# For another fill whose patient replied STOP
target/debug/refill-reminders stop store42-fill124
```

`start` returns the Flow and run IDs. Retrying the same start with the same fill ID, phone number, and timestamp returns the same run. Changing those inputs under the same fill ID returns a conflict. `status`, `refill`, and `stop` return JSON. An active record has a null `end_reason`. A stopped one has `refilled` or `stop`, and repeated actions return the original outcome. Stopping takes effect when Dex commits the action. One SMS request already under way can finish before the stop commits.

## Timing and delivery

- The first time uses the local calendar and IANA time zone supplied by the pharmacy. Past times run immediately. Invalid, ambiguous, or nonexistent local times run immediately with `chosen_time_unreadable` set.
- The next deadline is 72 elapsed hours after the previous send is confirmed. A delayed Worker resumes one reminder at a time. Each deadline survives a Worker restart in a durable Dex Timer.
- The gateway's documented `504 {"error":"gateway timeout"}` confirms that it already accepted the message. An unknown outcome is retried after 30 seconds while active, using the same reference. The count increments in the same Dex commit that schedules the next reminder.
- `reminders_sent` counts gateway-confirmed sends. If an action ends reminders while an earlier delivery outcome is still unknown, `unconfirmed_reminder` shows the outstanding reminder number. The gateway exposes only a send operation, so reconciliation after a stop could send a new message.

## Source checks

```sh
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo build --locked
mkdir -p .runtime/definitions
dexcli visualize src/reminder.rs --json --lint app --out .runtime/definitions/PrescriptionReminderFlow
jq -e '.valid' .runtime/definitions/PrescriptionReminderFlow.json
```

The graph flags the shared send and stop lock. The send holds it for a single HTTP attempt with a five-second client timeout. A failed attempt releases it before the durable retry delay. The controller retries lock conflicts with the same request ID for compatibility with servers that reject contended RPCs immediately.
