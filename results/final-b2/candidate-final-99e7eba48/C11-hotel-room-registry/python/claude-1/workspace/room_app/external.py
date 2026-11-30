"""Stand-ins for external services. Each returns a fixed result and calls nothing real."""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class KeyCardSetup:
    reference: str


async def set_up_key_cards(hotel_code: str, room_number: str, idempotency_key: str) -> KeyCardSetup:
    """Stub for the key-card system (the real one takes several minutes).

    A real client must pass `idempotency_key` so a retried call does not create a second set.
    """
    return KeyCardSetup(reference=f"KC-{hotel_code}-{room_number}")
