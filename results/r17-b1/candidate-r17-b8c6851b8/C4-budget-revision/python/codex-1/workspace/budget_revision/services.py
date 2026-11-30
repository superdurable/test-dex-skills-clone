import asyncio
import hashlib
import json
from datetime import timedelta

import httpx

APPROVAL_TIMEOUT = timedelta(hours=4, seconds=15)
COMPUTE_TIMEOUT = timedelta(minutes=5, seconds=15)
DRAFT_TIMEOUT = timedelta(seconds=30)


class BudgetServices:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def post(
        self,
        run_id: str,
        path: str,
        department: str,
        timeout: timedelta,
        *,
        amount_usd: float | None = None,
    ) -> httpx.Response:
        body: dict[str, str | float] = {"department": department}
        if amount_usd is not None:
            body["amount_usd"] = amount_usd
        identity = json.dumps([str(run_id), path, department], ensure_ascii=True)
        key = hashlib.sha256(identity.encode()).hexdigest()
        async with asyncio.timeout(timeout.total_seconds()):
            return await self.http.post(
                path, json=body, headers={"Idempotency-Key": key},
                timeout=httpx.Timeout(timeout.total_seconds(), connect=10, pool=10),
            )


def require_result(
    response: httpx.Response, department: str, field: str, expected: str | type
) -> None:
    response.raise_for_status()
    body = response.json()
    value = body.get(field)
    matches = (
        type(value) is expected if isinstance(expected, type) else value == expected
    )
    if body.get("department") != department or not matches:
        raise ValueError(f"Unexpected service response for {field}")
