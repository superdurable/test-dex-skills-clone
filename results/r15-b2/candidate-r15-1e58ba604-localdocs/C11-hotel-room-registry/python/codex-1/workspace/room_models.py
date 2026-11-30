from dataclasses import dataclass
from datetime import datetime, timezone
from enum import StrEnum
import hashlib
import json


class RoomStatus(StrEnum):
    CLEAN_VACANT = "clean_vacant"
    OCCUPIED = "occupied"
    NEEDS_CLEANING = "needs_cleaning"
    OUT_OF_ORDER = "out_of_order"


def validate_text(value: str, field: str, limit: int, *, allow_empty: bool = False) -> None:
    if not isinstance(value, str) or (not allow_empty and not value.strip()):
        raise ValueError(f"{field} must be a nonempty string")
    if "\0" in value or len(value.encode("utf-8")) > limit:
        raise ValueError(f"{field} must fit in {limit} UTF-8 bytes and contain no NUL")


@dataclass(frozen=True)
class RoomId:
    hotel_code: str
    room_number: str

    def __post_init__(self) -> None:
        validate_text(self.hotel_code, "hotel code", 128)
        validate_text(self.room_number, "room number", 128)

    @property
    def flow_id(self) -> str:
        identity = json.dumps([self.hotel_code, self.room_number], separators=(",", ":"))
        return "room-" + hashlib.sha256(identity.encode()).hexdigest()


def utc(value: datetime) -> datetime:
    if value.utcoffset() is None:
        raise ValueError("last cleaned time must include a timezone")
    return value.astimezone(timezone.utc)


@dataclass(frozen=True)
class Registration:
    room: RoomId
    status: RoomStatus
    rate_class: str
    housekeeping_notes: str = ""
    last_cleaned_at: datetime | None = None

    def __post_init__(self) -> None:
        RoomStatus(self.status)
        validate_text(self.rate_class, "rate class", 128)
        validate_text(self.housekeeping_notes, "housekeeping notes", 16384, allow_empty=True)
        if self.last_cleaned_at is not None:
            object.__setattr__(self, "last_cleaned_at", utc(self.last_cleaned_at))


@dataclass(frozen=True)
class RoomPatch:
    expected_revision: int
    status: RoomStatus | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None
    last_cleaned_at: datetime | None = None
    clear_last_cleaned: bool = False

    def __post_init__(self) -> None:
        if type(self.expected_revision) is not int or self.expected_revision < 1:
            raise ValueError("expected revision must be a positive integer")
        if self.status is not None:
            RoomStatus(self.status)
        if self.rate_class is not None:
            validate_text(self.rate_class, "rate class", 128)
        if self.housekeeping_notes is not None:
            validate_text(self.housekeeping_notes, "housekeeping notes", 16384, allow_empty=True)
        if self.last_cleaned_at is not None:
            if self.clear_last_cleaned:
                raise ValueError("choose a last cleaned time or clear it")
            object.__setattr__(self, "last_cleaned_at", utc(self.last_cleaned_at))


@dataclass(frozen=True)
class KeyCardSetup:
    setup_id: str
    lock_id: str
    encoder_profile: str


@dataclass(frozen=True)
class RoomState:
    hotel_code: str
    room_number: str
    status: RoomStatus
    rate_class: str
    housekeeping_notes: str
    last_cleaned_at: datetime | None
    registration_number: str
    key_card_setup: KeyCardSetup | None
    revision: int


@dataclass(frozen=True)
class PatchResult:
    applied: bool
    state: RoomState | None
