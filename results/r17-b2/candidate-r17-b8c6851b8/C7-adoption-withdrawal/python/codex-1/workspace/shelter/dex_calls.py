import asyncio
from collections.abc import Callable

from dex import AsyncClient, RPCInvokeOptions, RpcLockConflictError


async def invoke_action(
    client: AsyncClient, method: Callable[..., object], flow_id: str,
    input: object = None, *, request_id: str, run_id: str = "",
) -> None:
    options = RPCInvokeOptions(request_id=request_id)
    # Some Dex servers reject a concurrent lock acquisition immediately.
    # Keep the same request ID across those retries.
    for attempt in range(20):
        try:
            await client.invoke_rpc(
                method, flow_id, input, run_id=run_id, options=options
            )
            return
        except RpcLockConflictError:
            if attempt == 19:
                raise
            await asyncio.sleep(0.05)
