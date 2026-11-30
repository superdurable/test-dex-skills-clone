"""Minimal controller. Usage (DEX_SERVER_ADDRESS=host:port):
  controller.py start AGREEMENT_ID [TOTAL=360]
  controller.py now AGREEMENT_ID            # export the next one right now
  controller.py skip AGREEMENT_ID           # skip the next export
  controller.py retry AGREEMENT_ID N        # retry failed export N
  controller.py skip-failed AGREEMENT_ID N  # skip failed export N
  controller.py status AGREEMENT_ID         # done count + failed exports awaiting decision
  controller.py wait AGREEMENT_ID [SECONDS] # wait for the agreement to end
"""
import dataclasses
import json
import sys
from datetime import timedelta

from dex import StartFlowOptions

from parking_sync.app import FLOW, make_client
from parking_sync.flow import AgreementInput, FailedDecision, decide_options


def main(argv: list[str]) -> int:
    cmd, flow_id, rest = argv[0], argv[1], argv[2:]
    c = make_client()
    try:
        if cmd == "start":
            total = int(rest[0]) if rest else 360
            out = c.start_flow(FLOW, flow_id, AgreementInput(total),
                               StartFlowOptions(request_id=f"start:{flow_id}", ignore_already_started=True))
        elif cmd == "now":
            out = c.invoke_rpc(FLOW.export_now, flow_id)
        elif cmd == "skip":
            out = c.invoke_rpc(FLOW.skip_next_export, flow_id)
        elif cmd in ("retry", "skip-failed"):
            n = int(rest[0])
            action = "retry" if cmd == "retry" else "skip"
            out = c.invoke_rpc(FLOW.decide_failed_export, flow_id, FailedDecision(n, action),
                               options=decide_options(n))
        elif cmd == "status":
            out = c.invoke_rpc(FLOW.get_status, flow_id)
        elif cmd == "wait":
            r = c.wait_for_flow(flow_id, timedelta(seconds=int(rest[0]) if rest else 30))
            out = {"closed": True, "result": repr(r)}
        else:
            print(__doc__); return 2
        print(json.dumps(dataclasses.asdict(out) if dataclasses.is_dataclass(out) else out, default=str))
        return 0
    finally:
        c.close()


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
