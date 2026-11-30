"""HTTP calls to the provided consulate portal and notification services."""
import os

import httpx


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def _post(path: str, body: dict | None) -> dict:
    async with httpx.AsyncClient(timeout=15) as http:
        r = await http.post(_base() + path, json=body or {})
        r.raise_for_status()  # any refusal/error -> exception -> Dex retry
        return r.json()


async def submit_application(reference: str, application_number: str, traveler: str, documents: list[str]) -> str:
    data = await _post("/portal/applications", {
        "reference": reference, "application_number": application_number,
        "traveler": traveler, "documents": documents})
    return data["case_number"]


async def check_status(case_number: str) -> str:
    async with httpx.AsyncClient(timeout=15) as http:
        r = await http.get(f"{_base()}/portal/cases/{case_number}/security-check")
        r.raise_for_status()
        return r.json()["status"]


async def withdraw_case(case_number: str) -> None:
    await _post(f"/portal/cases/{case_number}/withdrawal", None)


async def notify_staff(application_number: str, message: str) -> None:
    await _post("/notifications/staff", {"application_number": application_number, "message": message})


async def notify_traveler(application_number: str, traveler: str, message: str) -> None:
    await _post("/notifications/travelers", {
        "application_number": application_number, "traveler": traveler, "message": message})
