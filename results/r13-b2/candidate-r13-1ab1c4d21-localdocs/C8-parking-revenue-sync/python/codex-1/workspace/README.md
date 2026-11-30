# Parking treasury sync

One Dex Flow owns each agreement and its fixed number of export slots. A durable
timer advances the schedule from the agreement start in six-hour intervals. An
accepted manual action consumes the next slot and anchors the next six-hour
interval at the time Dex handles the action. Booking and scheduling run
independently.

Each booking persists its amount before calling the ledger and uses a stable
reference derived from the agreement ID and export number. Dex retries a failed
booking up to three attempts in a batch. When a batch is exhausted, the Flow
records the export number, failure reason, and batch number. An operator decision
targets that specific batch and can start another batch or skip the slot. The
Flow completes when all slots have been booked or skipped.

The first automatic slot is due six hours after the agreement starts. The meter
service defines the takings period by export number. Skips consume the numbered
period without carrying its takings into a later period. Agreement IDs identify
a single agreement and should be kept unique across Dex environments that
share a ledger.

## Run the worker and controller

Use Python 3.11 or newer and a running Dex Server. The worker reads the
provided service URL from `DEX_TEST_SERVICES_URL` at startup. The controller
and worker use `DEX_SERVER_ADDRESS` (default `127.0.0.1:8801`), or the
`--dex-address` option before the command.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
export DEX_SERVER_ADDRESS=127.0.0.1:8801
.venv/bin/python controller.py worker
```

With the worker running, use another terminal to start an agreement and
inspect its progress.

```sh
.venv/bin/python controller.py start city-meters 360
.venv/bin/python controller.py status city-meters
```

Use the current `next_export_number` from status for a schedule action. Manual
actions are admitted before that slot's deadline.

```sh
.venv/bin/python controller.py run-next city-meters 1
.venv/bin/python controller.py skip-next city-meters 2
```

The on-call operator can read the `failed` list in status at any time. Each entry
shows the export number, reason, ledger reference, and decision batch. Use the
export number and batch of the specific entry to retry or skip it.

```sh
.venv/bin/python controller.py retry-failed city-meters 4 1
.venv/bin/python controller.py skip-failed city-meters 5 1
```

An accepted schedule action may still be awaiting dispatch. A retry starts a
new batch asynchronously. A decision with an outdated export number or batch
is rejected. If a controller call has an uncertain
outcome, resend the same command with the original `--request-id`.
`done` includes booked and skipped slots. `in_flight` counts dispatched slots
being read or booked, including those in an operator-initiated retry.
