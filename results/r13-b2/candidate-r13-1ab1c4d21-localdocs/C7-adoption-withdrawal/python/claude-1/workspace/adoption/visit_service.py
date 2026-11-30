"""Thin HTTP wrapper over the provided home visit service."""
import httpx

from .config import services_url

_TIMEOUT = httpx.Timeout(15.0)


def book(reference: str, visit_number: str, application_number: str, applicant: str, animal: str) -> str:
    r = httpx.post(
        f"{services_url()}/visits/home-visits",
        json={
            "reference": reference,
            "visit_number": visit_number,
            "application_number": application_number,
            "applicant": applicant,
            "animal": animal,
        },
        timeout=_TIMEOUT,
    )
    r.raise_for_status()
    return r.json()["status"]


def status(visit_number: str) -> str:
    r = httpx.get(f"{services_url()}/visits/home-visits/{visit_number}", timeout=_TIMEOUT)
    r.raise_for_status()
    return r.json()["status"]


def cancel(visit_number: str) -> str:
    """Idempotent: cancelling a scheduled/unbooked visit cancels; a done visit is unchanged."""
    r = httpx.post(f"{services_url()}/visits/home-visits/{visit_number}/cancellation", timeout=_TIMEOUT)
    r.raise_for_status()
    return r.json()["status"]
