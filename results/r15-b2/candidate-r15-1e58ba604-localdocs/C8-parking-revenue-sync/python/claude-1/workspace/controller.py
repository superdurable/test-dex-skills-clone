"""Minimal controller.
  start <agreement_id> <total_exports> [interval_seconds]
  now|skip-next <agreement_id>
  retry|skip <agreement_id> <export_number>
  status <agreement_id>      wait <agreement_id> [seconds]
"""
import json, sys
from datetime import timedelta
from dataclasses import asdict
from dex import Client, ClientOptions, LongPollTimeoutError
from parking_sync.app import SERVER, build
from parking_sync.flow import AGREEMENT_FLOW as F, AgreementInput, Decision, ScheduleInput, STATE, initial_options

cache, registry = build()
client = Client(registry, cache, ClientOptions(server_address=SERVER))


def fid(a): return f"parking-sync-{a}"


def status(a):
    s = client.get_attributes(fid(a), STATE).get(STATE)
    return {"agreement_id": a, "total_exports": s.total_exports, "exports_done": s.done,
            "booked": s.booked, "skipped": s.skipped, "next_export_to_schedule": s.next_export,
            "failed_waiting_for_decision": [asdict(f) for f in s.failed if not f.decision],
            "failed_decision_being_applied": [asdict(f) for f in s.failed if f.decision]}


def main(argv):
    cmd, a = argv[0], argv[1]
    if cmd == "start":
        total = int(argv[2]); iv = int(argv[3]) if len(argv) > 3 else 21600
        client.start_flow(F, fid(a), ScheduleInput(a, total, iv), initial_options(AgreementInput(a, total, iv)))
        out = "started"
    elif cmd == "now": out = client.invoke_rpc(F.request_export_now, fid(a))
    elif cmd == "skip-next": out = client.invoke_rpc(F.request_skip_next, fid(a))
    elif cmd in ("retry", "skip"):
        out = client.invoke_rpc(F.decide_failed_export, fid(a), Decision(int(argv[2]), cmd))
    elif cmd == "wait":
        try: out = str(client.wait_for_flow(fid(a), timedelta(seconds=int(argv[2]) if len(argv) > 2 else 30)))
        except LongPollTimeoutError: out = "still running"
    else: out = None
    if cmd != "status": print(getattr(out, "output", out))
    if cmd in ("status", "wait") or True:
        try: print(json.dumps(status(a), indent=1))
        except Exception as e: print("status unavailable:", e)

main(sys.argv[1:])
client.close(); cache.close()
