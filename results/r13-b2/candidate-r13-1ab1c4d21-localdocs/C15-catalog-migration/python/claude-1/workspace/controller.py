"""Minimal controller.

  python controller.py start  <migration_number> <branch_id>
  python controller.py status <migration_number>
  python controller.py wait   <migration_number> [timeout_seconds]
"""
import json
import sys
from datetime import timedelta

from dex import (
    Client, FlowNotActiveOrNotFoundError, LongPollTimeoutError, StartFlowOptions,
)

from migration.app import FLOW, REGISTRY, blob_cache, client_options
from migration.flow import (
    BRANCH, RECORDS_READ, RECORDS_WRITTEN, STATUS, MigrationRequest, MigrationResult,
)


def flow_id(number: str) -> str:
    return f"migration-{number}"


def start(client: Client, number: str, branch: str) -> dict:
    # Stable request ID: repeating the same start returns the existing run.
    opts = StartFlowOptions(request_id=f"start-{number}-{branch}", ignore_already_started=True)
    run_id = client.start_flow(FLOW, flow_id(number), MigrationRequest(number, branch), opts)
    return {"migration": number, "flow_id": flow_id(number), "run_id": run_id}


def status(client: Client, number: str) -> dict:
    v = client.get_attributes(flow_id(number), BRANCH, STATUS, RECORDS_READ, RECORDS_WRITTEN)
    return {
        "migration": number,
        "branch": v.get(BRANCH),
        "status": v.get(STATUS, "unknown"),
        "records_read": v.get(RECORDS_READ, 0),
        "records_written": v.get(RECORDS_WRITTEN, 0),
    }


def wait(client: Client, number: str, timeout: float) -> dict:
    try:
        r = client.wait_for_flow(flow_id(number), timedelta(seconds=timeout))
    except LongPollTimeoutError:
        return {**status(client, number), "finished": False}
    out = [c for c in r.completions]
    return {**status(client, number), "finished": True, "flow_status": str(r.status),
            "result": [c.decode(MigrationResult) for c in out]}


def main(argv: list[str]) -> int:
    if len(argv) < 3 or argv[1] not in ("start", "status", "wait"):
        print(__doc__)
        return 2
    cache = blob_cache()
    client = Client(REGISTRY, cache, client_options())
    try:
        cmd, number = argv[1], argv[2]
        if cmd == "start":
            result = start(client, number, argv[3])
        elif cmd == "status":
            result = status(client, number)
        else:
            result = wait(client, number, float(argv[3]) if len(argv) > 3 else 60)
        print(json.dumps(result, default=str))
    except FlowNotActiveOrNotFoundError:
        print(json.dumps({"error": "migration not found"}))
        return 1
    finally:
        client.close()
        cache.close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
