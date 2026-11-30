"""Client for the provided home visit service (base URL in DEX_TEST_SERVICES_URL)."""
import os

import httpx

_TIMEOUT = httpx.Timeout(15.0)


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def book_visit(reference: str, visit_number: str, application_number: str,
                     applicant: str, animal: str) -> str:
    body = {"reference": reference, "visit_number": visit_number}
    if application_number:
        body["application_number"] = application_number
    if applicant:
        body["applicant"] = applicant
    if animal:
        body["animal"] = animal
    async with httpx.AsyncClient(timeout=_TIMEOUT) as http:
        r = await http.post(f"{_base()}/visits/home-visits", json=body)
        r.raise_for_status()
        return r.json()["status"]


async def visit_status(visit_number: str) -> str:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as http:
        r = await http.get(f"{_base()}/visits/home-visits/{visit_number}")
        r.raise_for_status()
        return r.json()["status"]


async def cancel_visit(visit_number: str) -> str:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as http:
        r = await http.post(f"{_base()}/visits/home-visits/{visit_number}/cancellation")
        r.raise_for_status()
        return r.json()["status"]
