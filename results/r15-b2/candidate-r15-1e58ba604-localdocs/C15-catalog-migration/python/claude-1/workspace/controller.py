"""Minimal controller.

  python controller.py start  <migration_number> <branch_id>   start (idempotent per migration number)
  python controller.py status <migration_number>               records read / written + run status
  python controller.py wait   <migration_number> [seconds]     wait for the final report
Env: DEX_SERVER_ADDRESS (default localhost:8801), DEX_TEST_SERVICES_URL (used by the Worker).
"""
import json
import os
import sys
from datetime import timedelta

from dex import LongPollTimeoutError, FlowNotFoundError

from migration import flows as f
from migration.app import build


def status(app, number):
    fid = f.migration_flow_id(number)
    try:
        v = app.client.get_attributes(
            fid, f.RECORDS_READ, f.RECORDS_WRITTEN, f.PAGES_READ, f.PAGES_WRITTEN, f.READING_DONE)
        info = app.client.describe_flow(fid)
    except FlowNotFoundError:
        return {"migration_number": number, "state": "not started"}
    return {
        "migration_number": number,
        "run_status": str(getattr(info, "status", info)),
        "records_read": v.get(f.RECORDS_READ, 0),
        "records_written": v.get(f.RECORDS_WRITTEN, 0),
        "reading_done": v.get(f.READING_DONE, False),
    }


def main(argv):
    cmd = argv[1]
    app = build(os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"), run_worker=False)
    try:
        number = argv[2]
        if cmd == "start":
            from dex import StartFlowOptions
            fid = f.migration_flow_id(number)
            # Request ID = migration number: starting twice returns the same run.
            run = app.client.start_flow(
                app.migration_flow, fid, f.MigrationRequest(number, argv[3]),
                StartFlowOptions(request_id=f"start-{number}", ignore_already_started=True))
            print(json.dumps({"flow_id": fid, "run_id": run}))
        elif cmd == "status":
            print(json.dumps(status(app, number)))
        elif cmd == "wait":
            budget = int(argv[3]) if len(argv) > 3 else 3600
            for _ in range(max(1, budget // 30)):
                try:
                    r = app.client.wait_for_flow(f.migration_flow_id(number), timedelta(seconds=30))
                except LongPollTimeoutError:
                    print(json.dumps(status(app, number)), flush=True)
                    continue
                out = r.single_output(f.MigrationResult) if r.status.name == "COMPLETED" else None
                print(json.dumps({"status": r.status.name, "report": out and out.__dict__}))
                return
            sys.exit(2)
        else:
            sys.exit(__doc__)
    finally:
        app.close()


main(sys.argv)
