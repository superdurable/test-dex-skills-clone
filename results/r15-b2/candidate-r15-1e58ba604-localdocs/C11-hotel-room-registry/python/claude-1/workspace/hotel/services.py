"""HTTP calls to the provided property-management and key-card services."""
import os
from dataclasses import dataclass

import httpx


def base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


@dataclass(frozen=True)
class KeyCardSetup:
    setup_id: str
    lock_id: str
    encoder_profile: str


async def issue_registration_number(reference: str, hotel_code: str, room_number: str) -> str:
    async with httpx.AsyncClient(timeout=httpx.Timeout(30.0)) as http:
        r = await http.post(
            f"{base_url()}/pms/registration-numbers",
            json={"reference": reference, "hotel_code": hotel_code, "room_number": room_number},
        )
        r.raise_for_status()
        return r.json()["registration_number"]


async def setup_key_cards(reference: str, hotel_code: str, room_number: str) -> KeyCardSetup:
    # Documented to answer within 8 minutes; allow 9.
    async with httpx.AsyncClient(timeout=httpx.Timeout(9 * 60.0)) as http:
        r = await http.post(
            f"{base_url()}/key-cards/room-setups",
            json={"reference": reference, "hotel_code": hotel_code, "room_number": room_number},
        )
        r.raise_for_status()
        j = r.json()
        return KeyCardSetup(j["setup_id"], j["lock_id"], j["encoder_profile"])
