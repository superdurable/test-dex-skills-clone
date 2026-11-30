"""Stand-ins for external services: fixed results, no network."""
from dataclasses import dataclass


@dataclass(frozen=True)
class KeyCardSetup:
    reference: str


def set_up_key_cards(idempotency_key: str, hotel_code: str, room_number: str) -> KeyCardSetup:
    """Fake key-card provisioning. The real one takes minutes and honors the idempotency key."""
    return KeyCardSetup(reference=f"kc-{hotel_code}-{room_number}")
