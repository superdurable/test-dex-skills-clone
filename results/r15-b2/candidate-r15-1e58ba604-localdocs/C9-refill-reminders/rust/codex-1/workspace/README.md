# Prescription refill reminders

Each prescription fill owns one Dex Flow. Use a unique, opaque fill ID for each new reminder series. The controller exposes `start` for the initial fill, `refill` and `stop` to end reminders, and `status` to read the current state.

## Workflow

1. Resolve the requested local time using the IANA time zone database and record the result. If it is unreadable, record that flag and make the first reminder due immediately.
2. Wait on a durable Dex timer or a stop notification. On the timer, dispatch through the supplied SMS gateway. Each reminder uses a reference derived from the fill ID and ordinal. Repeating that reference is safe after a timeout or an interrupted Worker.
3. Commit the confirmed send count and schedule the next reminder 72 elapsed hours from confirmation. An unconfirmed gateway call retries with the same reference. Between retry bursts, a durable timer yields to stop actions.
4. Record the first committed stop reason. Refill and STOP share the dispatch lock, so after the reason commits, no new SMS is dispatched. The controller retries lock conflicts while an active dispatch settles. A message already sent to the gateway can arrive after the stop.

The state reports the number of sends confirmed by the supplied gateway. Its documented 504 means the send was applied, even if a confirmation replay also fails. With other transport failures the gateway supplies no delivery lookup, so an in-flight send that remains unconfirmed when reminders end may be absent from that count.

A valid time in the past is due immediately. Ambiguous and nonexistent local times are treated as unreadable. Each STOP event is assumed to have already been matched to the affected fill by the caller. Active flows have no expiration. After closure, status is readable for the Dex server's configured retention period.

## Run

Use Rust 1.97 or later and build with `cargo build --locked`. Point both the Worker and controller at the same Dex server with `DEX_SERVER_ADDRESS` (default `127.0.0.1:8801`). Set `DEX_TEST_SERVICES_URL` for the Worker to the supplied gateway base URL.

In one terminal start the Worker:

```sh
./target/debug/refill-reminders worker
```

Once it reports ready, run the controller from another terminal:

```sh
./target/debug/refill-reminders start fill-104 '+15550100104' '2026-12-01 09:00 Europe/Berlin'
./target/debug/refill-reminders status fill-104
./target/debug/refill-reminders refill fill-104
# For a separate fill when a patient replies STOP:
./target/debug/refill-reminders stop fill-105
```

Commands print JSON. You can repeat an identical start command after an uncertain response. A start with different details under an existing fill ID is rejected. Repeating an end action returns the original reason.

Run `./check.sh` to check formatting, lint, date handling and the Dex Flow graph.

For a fresh local Dex instance, choose two unused ports and a dedicated state directory under this project. For example, if 18801 and 18802 are free:

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .dex-data \
  --server-log-folder .dex-logs --open=false --connectors-mcp=false
```

Set `DEX_SERVER_ADDRESS=127.0.0.1:18801` in the Worker and controller terminals for that instance.
