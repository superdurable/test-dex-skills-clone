"""Minimal controller.  Usage (address defaults to $DEX_ADDRESS or 127.0.0.1:8801):

  controller.py worker                       run the Worker (long-lived)
  controller.py start ROUND_ID FILE.json     start a round; FILE: [{"department":..,"amount_usd":..},..]
  controller.py status ROUND_ID              per-department state (+report when finished)
  controller.py report ROUND_ID [--wait SEC] the finance report text (waits for the round to end)

The round has no human actions: approvals are automatic service calls.
"""
import argparse, asyncio, dataclasses, json, os, sys
from datetime import timedelta

from dex import LongPollTimeoutError, StartFlowOptions, IdReusePolicy
from budget_round.app import FLOW, make_client, run_worker
from budget_round.flow import Adjustment, RoundInput


def j(o):
    print(json.dumps(dataclasses.asdict(o) if dataclasses.is_dataclass(o) else o, indent=2, default=str))


async def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    p.add_argument("--cache-dir", default=os.environ.get("DEX_CACHE_DIR", ".local/cache"))
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start"); s.add_argument("round_id"); s.add_argument("file")
    s = sub.add_parser("status"); s.add_argument("round_id")
    s = sub.add_parser("report"); s.add_argument("round_id"); s.add_argument("--wait", type=int, default=0)
    a = p.parse_args()
    os.makedirs(a.cache_dir, exist_ok=True)
    if a.cmd == "worker":
        return await run_worker(a.address, a.cache_dir)
    client, cache = make_client(a.address, a.cache_dir)
    try:
        if a.cmd == "start":
            items = [Adjustment(x["department"], float(x["amount_usd"])) for x in json.load(open(a.file))]
            run = await client.start_flow(FLOW, a.round_id, RoundInput(items),
                                          StartFlowOptions(ignore_already_started=True, request_id=a.round_id))
            print(f"started round {a.round_id} run {run}")
        elif a.cmd == "status":
            res = await client.invoke_rpc(FLOW.get_round_status, a.round_id)
            j(res)
        else:
            end = a.wait
            while True:
                try:
                    await client.wait_for_flow(a.round_id, timeout=timedelta(seconds=max(1, min(end, 30))))
                    break
                except LongPollTimeoutError:
                    end -= 30
                    if end <= 0:
                        print("round still running", file=sys.stderr); sys.exit(2)
            st = await client.invoke_rpc(FLOW.get_round_status, a.round_id)
            print(st.report.text if st.report else "no report")
    finally:
        await client.close(); cache.close()

asyncio.run(main())
