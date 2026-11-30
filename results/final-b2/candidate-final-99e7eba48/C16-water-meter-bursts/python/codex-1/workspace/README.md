# Meter readings with Dex

A single controller admits readings into a durable SQLite inbox before acknowledging them. Its insertion order is the arrival order at this controller. It starts one Dex run for each distinct `(meter_id, sequence)` and waits for completion before starting the next for that meter. Different meters dispatch concurrently. The two Dex Steps call fixed-result service functions in order. The controller stores counts in SQLite; Dex stores each reading's completion and leak result as Attributes. A quiet meter has no task or active Flow.

The inbox is necessary because Dex documents a close race for externally published Channel messages: an RPC can succeed while a closing Flow leaves its publication unconsumed. SQLite is the authoritative admission and deduplication record; Dex owns the actual reading execution. The unique deterministic Flow ID and request ID allow a controller restarted after an uncertain start or completion to reattach. A duplicate with the same volume is acknowledged without adding work; a duplicate with a different volume is rejected.

## Run

Requires Python 3.11+, uv, and dexcli (tested with 1.48.0). In this directory:

```sh
uv sync --frozen --default-index https://pypi.org/simple
dexcli visualize meter_flow.py --schema-version 2.0 --json --out definitions/meter --python .venv/bin/python
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal run `.venv/bin/python controller.py`. The controller reads newline-delimited JSON on stdin and writes one JSON response per request on stdout; diagnostics go to stderr. It starts its Worker and waits for registration before reading requests. Examples:

```json
{"action":"receive","meter_id":"meter-1","sequence":1,"volume":12.5}
{"action":"status","meter_id":"meter-1"}
{"action":"reading_state","meter_id":"meter-1","sequence":1}
```

`status` reports received, done, and pending unique readings, including retained earlier runs. `reading_state` reads the Dex Attributes of that reading once its Flow exists. `METER_DB` and `DEX_ADDRESS` override the local inbox file and server address. EOF shuts the controller down; restart it with the same database and Dex server data to resume unfinished work.

## Assumptions and operational limits

- This minimal local controller is a single admission process, enforced with an advisory file lock. Arrival order means the order requests are committed by that process, not sequence-number order or network arrival at multiple gateway instances. A production multi-instance gateway needs a shared durable ordered partitioned inbox and exclusive per-meter dispatch, not independent copies of this SQLite file.
- A sequence number identifies a reading permanently within a meter. Records and completed Dex runs must be retained for the gateway's full retry horizon; this demonstration retains them indefinitely. Capacity, archival, retention, backup, and Dex run retention must be designed before deployment at 3 million meters.
- Consumption accepts the same meter and sequence idempotently, as specified. Leak checking must be read-only or independently idempotent, because a Step may execute again after an uncertain outcome. The placeholders always succeed; real service adapters need bounded calls, retry policies, and operational recovery. If a Dex run reaches a failed terminal state, the dispatcher stops that meter and logs the failure; it does not skip the reading or claim completion. Operator recovery is not implemented.
- SQLite and Dex data must both survive a restart. An acknowledged SQLite commit assumes durable local storage. The controller response acknowledges durable admission, not completion. The inbox is not an HA queue, and this demo has no network listener, authentication, or UI.
