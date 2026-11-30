"""Minimal controller: starts the Worker, triggers every user action, reads state.

  python controller.py --address 127.0.0.1:8801 worker
  python controller.py --address 127.0.0.1:8801 open-gym G1
  python controller.py ... register-member G1 " abc-12345" "Ada" gold 2025-03-01 [--belay]
  python controller.py ... update-member G1 ABC-12345 [--name N] [--tier T] [--waiver D] [--belay|--no-belay]
  python controller.py ... get-member G1 abc-12345
  python controller.py ... check-in G1 abc-12345 [--at ISO]
  python controller.py ... log-page G1 [--cursor N]
  python controller.py ... close-gym G1
"""
from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
import sys

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from gym.flows import ALL_FLOWS
from gym.service import GymService


def build(address: str, cache_dir: str):
    cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
    registry = Registry(ALL_FLOWS, allow_async_handlers=True)
    return registry, cache


async def run_worker(address: str, cache_dir: str) -> None:
    registry, cache = build(address, cache_dir)
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=64)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


def _json(o):
    if dataclasses.is_dataclass(o):
        return dataclasses.asdict(o)
    return o


async def run_action(args) -> None:
    registry, cache = build(args.address, args.cache_dir)
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.address))
    svc = GymService(client)
    try:
        c = args.cmd
        if c == "open-gym":
            out = await svc.open_gym(args.gym)
        elif c == "close-gym":
            out = await svc.close_gym(args.gym)
        elif c == "register-member":
            out = await svc.register_member(args.gym, args.card, args.name, args.tier,
                                            args.waiver, args.belay)
        elif c == "update-member":
            out = await svc.update_member(
                args.gym, args.card, name=args.name, tier=args.tier, waiver_signed=args.waiver,
                belay_certified=args.belay)
        elif c == "get-member":
            out = await svc.get_member(args.gym, args.card)
        elif c == "check-in":
            out = await svc.check_in(args.gym, args.card, args.at)
        elif c == "log-page":
            out = await svc.log_page(args.gym, args.cursor)
        else:
            raise SystemExit(f"unknown command {c}")
        print(json.dumps(out, default=_json, indent=2))
    finally:
        await client.close()
        cache.close()


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--address", default="127.0.0.1:8801")
    p.add_argument("--cache-dir", default=".local/cache")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    for name in ("open-gym", "close-gym"):
        sub.add_parser(name).add_argument("gym")
    r = sub.add_parser("register-member")
    for a in ("gym", "card", "name", "tier", "waiver"):
        r.add_argument(a)
    r.add_argument("--belay", action="store_true")
    u = sub.add_parser("update-member")
    u.add_argument("gym"); u.add_argument("card")
    u.add_argument("--name"); u.add_argument("--tier"); u.add_argument("--waiver")
    u.add_argument("--belay", dest="belay", action="store_true", default=None)
    u.add_argument("--no-belay", dest="belay", action="store_false")
    g = sub.add_parser("get-member"); g.add_argument("gym"); g.add_argument("card")
    ci = sub.add_parser("check-in"); ci.add_argument("gym"); ci.add_argument("card"); ci.add_argument("--at")
    lp = sub.add_parser("log-page"); lp.add_argument("gym"); lp.add_argument("--cursor", type=int)
    args = p.parse_args()
    asyncio.run(run_worker(args.address, args.cache_dir) if args.cmd == "worker" else run_action(args))


if __name__ == "__main__":
    main()
