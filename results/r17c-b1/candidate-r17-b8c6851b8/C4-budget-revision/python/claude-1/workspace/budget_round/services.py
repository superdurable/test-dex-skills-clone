"""HTTP calls to the provided approval and spreadsheet services."""
import os
from dataclasses import dataclass

import httpx


class Obsolete(Exception):
    """The spreadsheet service reported the adjustment as obsolete."""


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def _post(path: str, body: dict, timeout_s: float) -> dict:
    async with httpx.AsyncClient(timeout=timeout_s) as http:
        resp = await http.post(_base() + path, json=body)
    if resp.status_code == 409:
        data = resp.json()
        if data.get("outcome") == "obsolete":
            raise Obsolete(data.get("error", "obsolete"))
    resp.raise_for_status()  # 503 etc. -> exception -> Dex retry
    return resp.json()


async def check_approval(department: str, amount: float) -> str:
    # service answers within 4h; allow a margin
    data = await _post("/approvals/checks", {"department": department, "amount_usd": amount}, 4.5 * 3600)
    return str(data.get("result"))


async def open_draft(department: str, amount: float) -> str:
    data = await _post("/spreadsheet/revision-drafts", {"department": department, "amount_usd": amount}, 60)
    return str(data.get("draft_number"))


async def compute(department: str) -> None:
    await _post("/spreadsheet/revision-drafts/compute", {"department": department}, 9 * 60)


@dataclass(frozen=True)
class Saved:
    sheet_version: int


async def save(department: str) -> Saved:
    data = await _post("/spreadsheet/revision-drafts/save", {"department": department}, 60)
    return Saved(int(data["sheet_version"]))
