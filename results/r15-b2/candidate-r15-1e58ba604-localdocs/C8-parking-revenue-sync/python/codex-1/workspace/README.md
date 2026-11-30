# Parking meter treasury sync

One Dex Flow owns one agreement. It arms an absolute deadline for the next export and dispatches a separate booking branch when the deadline is reached. The branch reads the takings, commits the amount as input to the booking Step, and books with a deterministic reference. Three unsuccessful booking attempts put that export in the agreement's durable failure list. Scheduling continues while the operator decides how to resolve each failure. The Flow completes once all export slots are booked or skipped.

The first scheduled export is six hours after the agreement starts. Automatic exports advance from their scheduled deadline, including after a Worker outage. An operator's run-next or skip-next action replaces the oldest unissued slot and starts a new six-hour interval at acceptance. A failed-export decision leaves the schedule alone. Skipping consumes the numbered period in the meters API. Agreement IDs identify unique agreements and must not be recycled.

## Run

Install the pinned dependencies with `uv sync --locked` using Python 3.11 or newer. Point the controller and Worker at an available Dex server using `DEX_SERVER_ADDRESS` or the global `--server HOST:PORT` option. The Worker reads `DEX_TEST_SERVICES_URL` on startup.

With a Dex server running, start the Worker in its own terminal.

```sh
uv run python controller.py worker
```

From another terminal, use the controller.

```sh
uv run python controller.py start city-meters 360
uv run python controller.py status city-meters
uv run python controller.py run-next city-meters
uv run python controller.py skip-next city-meters
uv run python controller.py retry-failed city-meters 12
uv run python controller.py skip-failed city-meters 19
```

Each action prints whether it was accepted and the targeted export number. If a command's outcome is unknown, repeat the same command with its printed `--request-id` to let Dex replay the original result. Repeating `start` with the same agreement ID and count returns the same retained run.

`status` reads Dex directly and works while the Worker is offline, including for retained completed agreements. `done` counts booked and skipped exports. Unresolved failures appear with their export number, reference, and latest error. An accepted retry moves that export back to in-flight work and gives it a fresh three-attempt booking cycle. When it fails again, it returns to the failure list. Ledger calls can be repeated with the same reference, including after Worker interruption. The amount stays fixed once the meter read commits. An ambiguous transport error can still represent a booking the ledger received, so retrying uses the same booking reference.

## Check the source

```sh
uv run python -m py_compile parking_treasury.py controller.py
dexcli visualize parking_treasury.py --python .venv/bin/python --json
```
