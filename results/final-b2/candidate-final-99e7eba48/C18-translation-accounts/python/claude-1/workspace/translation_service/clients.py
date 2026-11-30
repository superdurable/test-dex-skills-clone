"""Late-bound access to the Dex Client for Steps (Registry and Client depend on the Flows)."""

from __future__ import annotations

import asyncio
import random
from typing import Any

from dex import AsyncClient, RpcLockConflictError


class ClientHolder:
    def __init__(self) -> None:
        self._client: AsyncClient | None = None

    def set(self, client: AsyncClient) -> None:
        self._client = client

    def get(self) -> AsyncClient:
        if self._client is None:
            raise RuntimeError("Dex client is not wired yet")
        return self._client


async def invoke_rpc_retrying_lock_conflicts(
    client: AsyncClient, rpc_method: Any, flow_id: str, value: object = None, attempts: int = 8
) -> Any:
    """Lock contention is not a queue: retry the RPC with short bounded backoff."""
    for attempt in range(attempts):
        try:
            return await client.invoke_rpc(rpc_method, flow_id, value)
        except RpcLockConflictError:
            if attempt == attempts - 1:
                raise
            await asyncio.sleep(min(0.05 * 2**attempt, 2.0) * (0.5 + random.random()))
