"""HTTP calls to the provided consulate portal and notification services."""
import os

import httpx

TIMEOUT = httpx.Timeout(10.0)


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def _call(method: str, path: str, body: dict | None = None) -> dict:
    async with httpx.AsyncClient(base_url=_base(), timeout=TIMEOUT) as http:
        resp = await http.request(method, path, json=body)
    data = resp.json()
    if resp.status_code != 200:
        raise RuntimeError(f"{method} {path} -> {resp.status_code}: {data.get('error', data)}")
    return data


async def submit_application(reference: str, application_number: str, traveler: str, documents: list[str]) -> str:
    data = await _call("POST", "/portal/applications", {
        "reference": reference,
        "application_number": application_number,
        "traveler": traveler,
        "documents": documents,
    })
    return data["case_number"]


async def security_check_status(case_number: str) -> str:
    data = await _call("GET", f"/portal/cases/{case_number}/security-check")
    return data["status"]


async def withdraw_case(case_number: str) -> None:
    await _call("POST", f"/portal/cases/{case_number}/withdrawal", {})


async def notify_staff(application_number: str, message: str) -> None:
    await _call("POST", "/notifications/staff", {"application_number": application_number, "message": message})


async def notify_traveler(application_number: str, traveler: str, message: str) -> None:
    await _call("POST", "/notifications/travelers", {
        "application_number": application_number, "traveler": traveler, "message": message})
