"""HTTP access to the provided services, with cancellation that closes the request."""
from __future__ import annotations

import asyncio
import os
from typing import Any, Awaitable

import httpx


def base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


class Cancelled(Exception):
    """The Step was canceled by Dex while the call was open."""


async def cancellable(context: Any, call: Awaitable[Any]) -> Any:
    """Run `call`; if Dex requests cancellation, cancel it (closing the HTTP
    connection, which ends provider billing / withdraws the crew request)."""
    task = asyncio.ensure_future(call)
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=0.2)
            if done:
                return task.result()
            if context.is_cancellation_requested():
                raise Cancelled()
    finally:
        if not task.done():
            task.cancel()
            try:
                await task
            except BaseException:
                pass


async def post(path: str, body: dict[str, Any], timeout_s: float) -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=timeout_s) as c:
        r = await c.post(base_url() + path, json=body)
        r.raise_for_status()
        return r.json()


async def get(path: str, params: dict[str, Any], timeout_s: float) -> dict[str, Any]:
    async with httpx.AsyncClient(timeout=timeout_s) as c:
        r = await c.get(base_url() + path, params=params)
        r.raise_for_status()
        return r.json()
