"""Shared data types and durable state definitions for a guest room."""
from __future__ import annotations

import hashlib
import json
from dataclasses import asdict, dataclass
from datetime import datetime

from dex import Attribute

STATUS_CLEAN_VACANT = "clean_vacant"
STATUS_OCCUPIED = "occupied"
STATUS_NEEDS_CLEANING = "needs_cleaning"
STATUS_OUT_OF_ORDER = "out_of_order"
STATUSES = (STATUS_CLEAN_VACANT, STATUS_OCCUPIED, STATUS_NEEDS_CLEANING, STATUS_OUT_OF_ORDER)

STORE_NAME = "rooms"  # Attribute Store (see deploy/attribute-store.yaml)


def room_flow_id(hotel_code: str, room_number: str) -> str:
    """One Flow per room. Format is a storage contract: deploy/attribute-store.yaml rowKey."""
    if not hotel_code or any(c in hotel_code for c in "~:/"):
        raise ValueError("hotel_code must be non-empty and contain none of '~', ':', '/'")
    if not room_number:
        raise ValueError("room_number must be non-empty")
    return f"room~{hotel_code}~{room_number}"


@dataclass(frozen=True)
class RoomDetails:
    """What a manager supplies when registering a room."""

    hotel_code: str
    room_number: str
    rate_class: str
    housekeeping_notes: str = ""

    def request_id(self) -> str:
        """Identical details => identical id, so a repeat registration is recognised."""
        canonical = json.dumps(asdict(self), sort_keys=True, separators=(",", ":"))
        return "register-" + hashlib.sha256(canonical.encode()).hexdigest()


@dataclass(frozen=True)
class RoomRef:
    hotel_code: str
    room_number: str


@dataclass(frozen=True)
class RegistrationResult:
    hotel_code: str
    room_number: str
    registration_number: str


@dataclass(frozen=True)
class KeyCardResult:
    setup_id: str
    lock_id: str
    encoder_profile: str


@dataclass(frozen=True)
class RoomChange:
    """A partial change; None fields are left alone.

    expected_revision: the revision the person was looking at. If the room has
    moved on, nothing is applied and the person is told to try again.
    """

    expected_revision: int | None = None
    status: str | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None


@dataclass(frozen=True)
class ChangeOutcome:
    applied: bool
    revision: int
    reason: str = ""


@dataclass(frozen=True)
class RoomState:
    hotel_code: str
    room_number: str
    status: str
    rate_class: str
    housekeeping_notes: str
    last_cleaned_at: datetime | None
    registration_number: str | None
    key_card: KeyCardResult | None
    revision: int


# --- Durable state -----------------------------------------------------------------
# One lock (the revision Attribute's) serialises every writer of the room's state.
# Column names of the room_states table equal these Attribute names.
REVISION = Attribute("revision", int, sync_to_attribute_store=True, writes_require_lock=True)
STATUS = Attribute("status", str, sync_to_attribute_store=True, writes_require_lock=REVISION)
RATE_CLASS = Attribute("rate_class", str, sync_to_attribute_store=True, writes_require_lock=REVISION)
HOUSEKEEPING_NOTES = Attribute(
    "housekeeping_notes", str, sync_to_attribute_store=True, writes_require_lock=REVISION
)
LAST_CLEANED_AT = Attribute(
    "last_cleaned_at", datetime, sync_to_attribute_store=True, writes_require_lock=REVISION
)
REGISTRATION_NUMBER = Attribute(
    "registration_number", str, sync_to_attribute_store=True, writes_require_lock=REVISION
)
KEY_CARD_SETUP_ID = Attribute(
    "key_card_setup_id", str, sync_to_attribute_store=True, writes_require_lock=REVISION
)
KEY_CARD_LOCK_ID = Attribute(
    "key_card_lock_id", str, sync_to_attribute_store=True, writes_require_lock=REVISION
)
KEY_CARD_ENCODER_PROFILE = Attribute(
    "key_card_encoder_profile", str, sync_to_attribute_store=True, writes_require_lock=REVISION
)
# 0 until the registration number is saved; lets register_room return at that moment.
REGISTERED = Attribute("registered", int, writes_require_lock=REVISION)

ALL_ATTRIBUTES = (
    REVISION, STATUS, RATE_CLASS, HOUSEKEEPING_NOTES, LAST_CLEANED_AT, REGISTRATION_NUMBER,
    KEY_CARD_SETUP_ID, KEY_CARD_LOCK_ID, KEY_CARD_ENCODER_PROFILE, REGISTERED,
)
