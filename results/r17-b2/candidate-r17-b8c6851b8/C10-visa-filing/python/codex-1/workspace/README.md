# Visa applications

Each application number identifies one Dex Flow. Dex stores the application, its portal case number, observed check status, pickup choice, and current outcome. The controller is a trusted CLI and Python API for the agency to call. The Worker calls the HTTP services in [SERVICES.md](SERVICES.md).

- Submission uses a stable portal reference. Dex retries failed submissions up to five attempts. After exhaustion it records `submission failed` and sends a staff notification.
- A durable Timer drives status lookups. A separate three-day Timer, anchored to submission acceptance, records `check overdue` and schedules a staff notice if Dex has yet to observe approval or refusal, even if a lookup is failing. The portal provides only the current status. Polling continues after escalation. A later approval opens pickup selection, while a refusal ends the application. The overdue flag remains in the record.
- After approval, a typed RPC durably accepts the traveler's slot and wakes the pickup Step. Recording the selection finishes the application. The supplied services have no slot inventory or booking endpoint.
- The 14-day Dex Flow timeout records `expired`, cancels check and pickup work, then withdraws the case and notifies the traveler. If submission is still settling, cleanup waits for its case number. The portal can reconcile an ambiguous in-flight submission by replaying its reference.
- A read returns the current committed snapshot. A watch emits that snapshot immediately, then waits on its Dex revision and reloads the latest committed snapshot. Subscribers can skip intermediate versions and can open a watch after the Flow finishes.

The portal deduplicates submission by reference. Its API offers no lookup by reference, so settling an ambiguous submission at expiry might submit and immediately withdraw a case. The withdrawal affects the same case on replay. The notification API supplies no deduplication key or delivery lookup, so a send whose response or Dex commit is lost can be repeated.

## Install and run

Requires Python 3.11 or newer, a running Dex Server, and the supplied services URL in `DEX_TEST_SERVICES_URL`.

```sh
python -m pip install .
export DEX_SERVER_ADDRESS=127.0.0.1:8801
visa worker
```

Run the controller in another terminal with the same environment.

```sh
visa start APP-42 "Example Traveler" --document passport.pdf --document itinerary.pdf
visa get APP-42
visa watch APP-42
visa choose-slot APP-42 "2026-12-10T14:30:00-08:00"
```

`watch` prints one JSON snapshot per line and can run alongside the other commands. Pickup is available when the state reads `awaiting pickup slot`. The slot is an opaque nonempty string. Set `DEX_VISA_POLL_SECONDS` on the Worker to change the default lookup interval of 60 seconds. This setting leaves both business deadlines at their documented lengths.

The Python controller exposes the same operations as `Controller.start`, `Controller.get`, `Controller.watch`, and `Controller.choose_slot`. Repeating the same start returns its run ID. A different payload for the same number is rejected. Repeating the accepted slot returns success.

Run `dexcli visualize visa_application/flow.py --json --lint app` to check the Flow Definition Graph.
