"""Room identities, registration details, snapshots, and edits."""

import hashlib
import json
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from enum import StrEnum


class RoomStatus(StrEnum):
    CLEAN_AND_VACANT = "clean_and_vacant"
    OCCUPIED = "occupied"
    NEEDS_CLEANING = "needs_cleaning"
    OUT_OF_ORDER = "out_of_order"


def utc_timestamp(value: str | None) -> str | None:
    if value is None:
        return None
    parsed = datetime.fromisoformat(value)
    if parsed.utcoffset() is None:
        raise ValueError("last_cleaned_at must include a time zone")
    return parsed.astimezone(timezone.utc).isoformat()


def require_text(value: str, field: str) -> None:
    if not value or not value.strip() or "\x00" in value:
        raise ValueError(f"{field} must contain text and no NUL characters")


def stable_digest(value: object) -> str:
    wire = json.dumps(value, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(wire.encode()).hexdigest()


@dataclass(frozen=True)
class RoomIdentity:
    hotel_code: str
    room_number: str

    def __post_init__(self) -> None:
        require_text(self.hotel_code, "hotel_code")
        require_text(self.room_number, "room_number")

    @property
    def flow_id(self) -> str:
        return f"room-{stable_digest([self.hotel_code, self.room_number])}"


@dataclass(frozen=True)
class RoomRegistration(RoomIdentity):
    status: RoomStatus
    rate_class: str
    housekeeping_notes: str = ""
    last_cleaned_at: str | None = None

    def __post_init__(self) -> None:
        super().__post_init__()
        require_text(self.rate_class, "rate_class")
        if "\x00" in self.housekeeping_notes:
            raise ValueError("housekeeping_notes must contain no NUL characters")
        object.__setattr__(self, "status", RoomStatus(self.status))
        object.__setattr__(self, "last_cleaned_at", utc_timestamp(self.last_cleaned_at))


@dataclass(frozen=True)
class RegisteredRoom:
    registration: RoomRegistration
    registration_number: str


@dataclass(frozen=True)
class KeyCards:
    setup_id: str
    lock_id: str
    encoder_profile: str


@dataclass(frozen=True)
class RoomState(RoomRegistration):
    registration_number: str = ""
    revision: int = 1
    key_cards: KeyCards | None = None


@dataclass(frozen=True)
class RoomEdit:
    expected_revision: int
    status: RoomStatus | None = None
    rate_class: str | None = None
    housekeeping_notes: str | None = None
    last_cleaned_at: str | None = None
    clear_last_cleaned: bool = False

    def __post_init__(self) -> None:
        if self.expected_revision < 1:
            raise ValueError("expected_revision must be positive")
        if self.clear_last_cleaned and self.last_cleaned_at is not None:
            raise ValueError("choose a last-cleaned timestamp or clear it")
        if self.rate_class is not None:
            require_text(self.rate_class, "rate_class")
        if self.housekeeping_notes is not None and "\x00" in self.housekeeping_notes:
            raise ValueError("housekeeping_notes must contain no NUL characters")
        if self.status is not None:
            object.__setattr__(self, "status", RoomStatus(self.status))
        object.__setattr__(self, "last_cleaned_at", utc_timestamp(self.last_cleaned_at))

    def apply(self, room: RoomState) -> RoomState:
        changes = {
            field: value
            for field, value in (
                ("status", self.status),
                ("rate_class", self.rate_class),
                ("housekeeping_notes", self.housekeeping_notes),
                ("last_cleaned_at", self.last_cleaned_at),
            )
            if value is not None
        }
        if self.clear_last_cleaned:
            changes["last_cleaned_at"] = None
        return replace(room, **changes)


@dataclass(frozen=True)
class EditResult:
    room: RoomState | None
    conflict: str | None = None


