# Smart-meter readings on Dex (Python)

- `meter_app/flow.py` – `MeterReadingFlow`, the process.
- `meter_app/services.py` – fixed-result stand-ins for the consumption and leak services.
- `meter_app/controller.py` – minimal controller: starts the Worker/Client, `accept_reading` (gateway hand-off), `get_progress`, `wait_until_done`, plus a demo.

Run: `uv venv .venv && uv pip install -r requirements.txt`, start `dexcli dev`, then
`.venv/bin/python -m meter_app.controller <server-address>` (default `127.0.0.1:28931`).
Check the graph: `dexcli visualize meter_app/flow.py --language python --python .venv/bin/python --json --out DIR/meter`.

## Design
- Flow ID `meter-<id>`. One run per *burst*: the first reading starts it (carried as start input),
  later ones are queued by the `accept_reading` RPC into the `readings` Channel.
- Steps: `AddConsumption` -> `CheckLeak` -> (`AwaitReading` -> `AddConsumption` ...). One reading at a time, FIFO = arrival order.
  Two Steps so a retry of the leak check never repeats the consumption call; consumption also gets
  the `meter:sequence` reference.
- Closing: `CheckLeak` completes the run with `force_complete_if_channels_empty`, atomically checking
  the Channel. A reading queued just before that check is consumed. One arriving after closure gets
  "not active" from the RPC, and the controller starts a new run (`ALLOW_IF_NOT_RUNNING`). Nothing is left running for a quiet meter.
- Progress: `received`, `handled`, `failed` Attributes (also in Dex Web Summary/Display); `get_progress` reads them.
  Done = handled + failed.
- Repeats: the start uses a stable request ID per reading; queued readings are deduped by sequence number (AttributeMap).

## Assumptions
- Dedup of a repeated reading is per run (burst). A repeat arriving after the run closed is processed again;
  the consumption service ignores repeats by reference, the leak check is repeated (harmless).
- The gateway delivers a meter's readings to `accept_reading` one after another (awaiting each), so arrival order is call order.
- After 5 failed attempts / 5 min a reading is parked in `failed` / `failed-sequences` and the run continues; no manual recovery UI.
- Counters describe the current or last retained run of the meter.
- The ingest retries up to 20 times, then raises so the gateway resends.
- Only the local `dexcli dev` stack was exercised (50-reading burst with a repeat, then a later reading); no pytest suite, no real services.
