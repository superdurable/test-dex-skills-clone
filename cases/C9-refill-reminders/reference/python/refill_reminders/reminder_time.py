"""Parses a pharmacy-entered local time such as "2026-12-01 09:00 Europe/Berlin"."""

from __future__ import annotations

import re
from datetime import datetime, timezone
from functools import cache
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError, available_timezones

_LOCAL_REMINDER_TIME = re.compile(
    r"^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) ([A-Za-z][A-Za-z0-9_+\-/]*)$"
)


class UnreadableReminderTimeError(ValueError):
    def __init__(self, text: str, reason: str) -> None:
        super().__init__(f'unreadable reminder time "{text}": {reason}')


def parse_local_reminder_time(text: str) -> datetime:
    """Returns the UTC instant of the local wall time in the given zone.

    A time skipped by a daylight-saving change is unreadable; a repeated time
    takes the earlier instant.
    """
    match = _LOCAL_REMINDER_TIME.match(text.strip())
    if match is None:
        raise UnreadableReminderTimeError(text, "expected YYYY-MM-DD HH:MM Area/City")
    year, month, day, hour, minute = (int(part) for part in match.group(1, 2, 3, 4, 5))
    zone_name = match.group(6)
    # Exact IANA names only: ZoneInfo alone would accept any case on a case-insensitive disk.
    if zone_name not in _iana_zone_names():
        raise UnreadableReminderTimeError(text, f"unknown time zone {zone_name}")
    try:
        zone = ZoneInfo(zone_name)
    except (ZoneInfoNotFoundError, ValueError, OSError) as error:
        raise UnreadableReminderTimeError(text, f"unknown time zone {zone_name}") from error
    try:
        wall_clock = datetime(year, month, day, hour, minute)
    except ValueError as error:
        raise UnreadableReminderTimeError(text, "no such calendar date or time") from error
    matching_instants = []
    for fold in (0, 1):
        instant = wall_clock.replace(tzinfo=zone, fold=fold).astimezone(timezone.utc)
        if instant.astimezone(zone).replace(tzinfo=None) == wall_clock:
            matching_instants.append(instant)
    if not matching_instants:
        raise UnreadableReminderTimeError(text, "no such local time in that zone")
    return min(matching_instants)


@cache
def _iana_zone_names() -> frozenset[str]:
    return frozenset(available_timezones())
