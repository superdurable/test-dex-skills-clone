"""Minimal controller.

  python controller.py --dex-address HOST:PORT worker
  python controller.py --dex-address HOST:PORT start ROUND_ID Dept=amount [Dept=amount ...]
  python controller.py --dex-address HOST:PORT status ROUND_ID
  python controller.py --dex-address HOST:PORT report ROUND_ID [--wait SECONDS]

The round has no other user actions: all approvals/applications run by themselves.
"""
import argparse
import asyncio
import dataclasses
import json
from datetime import timedelta

from dex import FlowStatus, LongPollTimeoutError, StartFlowOptions

from budget_round.app import client_only, run_worker
from budget_round.flow import DEPARTMENTS, RECORDS, REPORT, ROUND_FLOW, Adjustment, RoundInput


def dump(o):
    return json.dumps(dataclasses.asdict(o) if dataclasses.is_dataclass(o) else o, indent=2, default=str)


async def read_state(client, flow_id: str) -> dict:
    info = await client.describe_flow(flow_id)
    base = await client.get_attributes(flow_id, DEPARTMENTS, REPORT)
    names = base.get(DEPARTMENTS) or []
    vals = await client.get_attributes(flow_id, *[RECORDS.instance(n) for n in names]) if names else None
    return {
        "flow_status": str(getattr(info, "status", info)),
        "departments": {n: dataclasses.asdict(vals.get(RECORDS.instance(n))) if vals and vals.get(RECORDS.instance(n)) else None for n in names},
        "report": dataclasses.asdict(base.get(REPORT)) if base.get(REPORT) else None,
    }


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dex-address", default="127.0.0.1:8801")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start"); s.add_argument("round_id"); s.add_argument("adjustments", nargs="*")
    t = sub.add_parser("status"); t.add_argument("round_id")
    r = sub.add_parser("report"); r.add_argument("round_id"); r.add_argument("--wait", type=int, default=0)
    a = ap.parse_args()

    if a.cmd == "worker":
        await run_worker(a.dex_address)
        return
    async with client_only(a.dex_address) as client:
        if a.cmd == "start":
            adj = []
            for item in a.adjustments:
                d, amt = item.rsplit("=", 1)
                adj.append(Adjustment(d, float(amt)))
            run = await client.start_flow(ROUND_FLOW, a.round_id, RoundInput(adj),
                                          StartFlowOptions())
            print(f"started {a.round_id} run {run}")
        elif a.cmd == "status":
            print(json.dumps(await read_state(client, a.round_id), indent=2))
        else:
            if a.wait:
                try:
                    res = await client.wait_for_flow(a.round_id, timedelta(seconds=a.wait))
                    print("flow status:", res.status)
                except LongPollTimeoutError:
                    print("still running")
            print(json.dumps(await read_state(client, a.round_id), indent=2))


asyncio.run(main())
