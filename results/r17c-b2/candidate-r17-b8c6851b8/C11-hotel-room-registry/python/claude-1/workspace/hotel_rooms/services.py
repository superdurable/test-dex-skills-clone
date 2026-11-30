"""Clients for the provided property-management and key-card services."""
from __future__ import annotations

import os

import httpx

from .model import KeyCardResult


def base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def request_registration_number(reference: str, hotel_code: str, room_number: str) -> str:
    """Idempotent by `reference`: the same reference always yields the same number."""
    async with httpx.AsyncClient(timeout=httpx.Timeout(30.0)) as http:
        response = await http.post(
            f"{base_url()}/pms/registration-numbers",
            json={"reference": reference, "hotel_code": hotel_code, "room_number": room_number},
        )
        response.raise_for_status()
        return str(response.json()["registration_number"])


# The documented worst case for one setup call is 8 minutes.
KEY_CARD_CALL_TIMEOUT_SECONDS = 9 * 60


async def set_up_key_cards(reference: str, hotel_code: str, room_number: str) -> KeyCardResult:
    """Idempotent by `reference`: repeated setups with it are one setup."""
    timeout = httpx.Timeout(KEY_CARD_CALL_TIMEOUT_SECONDS, connect=10.0)
    async with httpx.AsyncClient(timeout=timeout) as http:
        response = await http.post(
            f"{base_url()}/key-cards/room-setups",
            json={"reference": reference, "hotel_code": hotel_code, "room_number": room_number},
        )
        response.raise_for_status()
        body = response.json()
        return KeyCardResult(
            setup_id=body["setup_id"],
            lock_id=body["lock_id"],
            encoder_profile=body["encoder_profile"],
        )
