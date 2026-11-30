from dataclasses import dataclass
from datetime import datetime, timezone
from enum import Enum
from hashlib import sha256
import json


class Status(str, Enum):
    CLEAN_AND_VACANT = "clean_and_vacant"
    OCCUPIED = "occupied"
    NEEDS_CLEANING = "needs_cleaning"
    OUT_OF_ORDER = "out_of_order"


def cleaned_timestamp(value: str | None) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ValueError("last_cleaned_at must be an ISO 8601 timestamp or null")
    timestamp = datetime.fromisoformat(value)
    if timestamp.utcoffset() is None:
        raise ValueError("last_cleaned_at must include a UTC offset")
    return timestamp.astimezone(timezone.utc).isoformat()


def validate_text(value: str, field: str, *, nonempty: bool = False) -> None:
    if not isinstance(value, str) or "\x00" in value or (nonempty and not value.strip()):
        raise ValueError(f"Invalid {field}")


@dataclass(frozen=True)
class RoomIdentity:
    hotel_code: str
    room_number: str

    def __post_init__(self) -> None:
        for field in ("hotel_code", "room_number"):
            value = getattr(self, field)
            validate_text(value, field, nonempty=True)
            if len(value) > 128:
                raise ValueError(f"{field} must be at most 128 characters")

    @property
    def flow_id(self) -> str:
        identity = json.dumps([self.hotel_code, self.room_number]).encode()
        return f"room-{sha256(identity).hexdigest()}"


@dataclass(frozen=True)
class RoomDetails:
    status: Status
    rate_class: str
    housekeeping_notes: str = ""
    last_cleaned_at: str | None = None

    def __post_init__(self) -> None:
        object.__setattr__(self, "status", Status(self.status))
        validate_text(self.rate_class, "rate_class", nonempty=True)
        validate_text(self.housekeeping_notes, "housekeeping_notes")
        object.__setattr__(self, "last_cleaned_at", cleaned_timestamp(self.last_cleaned_at))


@dataclass(frozen=True)
class Registration:
    room: RoomIdentity
    details: RoomDetails


@dataclass(frozen=True)
class KeyCardSetup:
    setup_id: str
    lock_id: str
    encoder_profile: str


@dataclass(frozen=True)
class RoomState:
    hotel_code: str
    room_number: str
    status: Status
    rate_class: str
    housekeeping_notes: str
    last_cleaned_at: str | None
    registration_number: str
    revision: int
    key_card_setup: KeyCardSetup | None = None

    def __post_init__(self) -> None:
        # The SDK permits raw JSON for a union field if a typed decode fails.
        if self.key_card_setup is not None and not isinstance(self.key_card_setup, KeyCardSetup):
            raise ValueError("Invalid key_card_setup")


@dataclass(frozen=True)
class RoomUpdate:
    expected_revision: int
    changes: dict[str, str | None]


@dataclass(frozen=True)
class UpdateReply:
    room: RoomState | None = None
    error: str | None = None


@dataclass(frozen=True)
class IssuedRegistration:
    request: Registration
    registration_number: str
