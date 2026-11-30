# Parking treasury agreement

Python 3.12+, Dex Python SDK 1.45.17, and dexcli 1.48.0. One `ParkingAgreement` Flow owns a fixed number of numbered exports. The schedule starts a booking branch and its next timer in parallel. The booking Step retries three times; exhausted failures keep their reference, amount, and error in durable state. A retry starts a fresh three-attempt cycle using that same reference; skipping resolves that particular failure. `done` counts booked and skipped exports, and the agreement completes only when all its slots are resolved. Flow IDs cannot be reused, which keeps ledger references unique across agreements.

## Run

```sh
uv sync
PATH=/opt/homebrew/bin:$PATH dexcli visualize parking_flow.py --schema-version 2.0 --json --out definitions/parking
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal:
.venv/bin/python controller.py worker
# In another terminal, use a unique agreement ID and unique request IDs:
.venv/bin/python controller.py start agreement-1 360 start-1
.venv/bin/python controller.py now agreement-1 now-1
.venv/bin/python controller.py skip-next agreement-1 skip-1
.venv/bin/python controller.py state agreement-1
.venv/bin/python controller.py retry agreement-1 3 retry-3-1
.venv/bin/python controller.py skip-failed agreement-1 4 skip-4-1
```

Use `--server HOST:PORT` before the command if the server differs. Commands return accepted/rejected, a run ID, or JSON state. Wait for the worker to register before starting. State remains readable after completion. The caller must authenticate operators and authorize their commands; this local CLI has no authentication or UI. A stable, unique request ID per intended command supports safe transport retries. A failed slot accepts only one decision at a time. Exports are numbered from 1; `count` is limited to 10,000 to bound the state payload. Skipped slots count as done. An operator-triggered export or skip takes the next slot and rearms the six-hour wait.

## Service assumptions and limitations

`meter_takings` and `ledger_book` are deliberately fixed functions, not integrations: each non-skipped export receives 10,000 cents and the ledger always succeeds. The reference is `flow-id:export:number`. Production meter collection must provide a durable, idempotent snapshot of each non-overlapping interval, including takings carried over when a scheduled export is skipped; production ledger booking must honor the reference, including after an unknown outcome. The fixed stand-ins cannot demonstrate actual aggregation, deduplication, rejection, or recovery from an uncertain remote outcome.

The six-hour durable timer is measured from when Dex starts each wait. As a result, worker or server dispatch delays can move the schedule, and an operator command takes effect when its waiting Step processes it, rather than exactly at the request instant. A timer and a command arriving together can also race at the last slot. These limitations mean this implementation does **not** establish the requested exact start-anchored rhythm or exact operator-time reset. A production solution needs a durable source of event timestamps and absolute deadlines or equivalent scheduling support, plus an atomic rule for that race. The fixed service functions also do not establish exactly-once behavior against a real ledger.

The state uses a bounded list because the agreement count is capped; it is not suited to unbounded histories. The SDK's Step timeout and retries bound attempts, but real service code must itself enforce its call timeout. The local controller is a demonstration boundary, not a production access-control service.
