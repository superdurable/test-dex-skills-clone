"""External services, replaced by functions that return fixed results.

No real consulate portal or notification service is called. Every operation is
idempotent on the key it receives, as the real services would have to be.
"""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Mapping, Sequence
from typing import Protocol


class PortalError(Exception):
    """A refused or failed portal call. The process treats it as retryable."""


class ConsulatePortal(Protocol):
    async def submit_application(
        self, reference: str, traveler: str, documents: Sequence[str]
    ) -> str:
        """Submit once per reference and return the case number."""
        ...

    async def lookup_status(self, case_number: str) -> str:
        """Return received, in review, approved, or refused."""
        ...

    async def withdraw_case(self, reference: str) -> None:
        """Withdraw the case submitted under this reference; repeats are harmless."""
        ...


class Notifier(Protocol):
    async def notify_staff(self, key: str, application_number: str, reason: str) -> None: ...

    async def notify_traveler(self, key: str, application_number: str, message: str) -> None: ...


class StubConsulatePortal:
    """Fixed results: the check walks through `check_script`, then stays on its last value."""

    def __init__(
        self,
        check_script: Sequence[str] = ("received", "in review", "approved"),
        scripts_by_suffix: Mapping[str, Sequence[str]] | None = None,
    ) -> None:
        self._script = tuple(check_script)
        self._by_suffix = {k: tuple(v) for k, v in (scripts_by_suffix or {}).items()}
        self._lookups: dict[str, int] = defaultdict(int)
        self.withdrawn: list[str] = []

    async def submit_application(
        self, reference: str, traveler: str, documents: Sequence[str]
    ) -> str:
        return f"CASE-{reference}"

    async def lookup_status(self, case_number: str) -> str:
        script = next(
            (v for k, v in self._by_suffix.items() if case_number.endswith(k)), self._script
        )
        index = min(self._lookups[case_number], len(script) - 1)
        self._lookups[case_number] += 1
        return script[index]

    async def withdraw_case(self, reference: str) -> None:
        self.withdrawn.append(reference)


class StubNotifier:
    def __init__(self) -> None:
        self.sent: list[tuple[str, str, str, str]] = []

    async def notify_staff(self, key: str, application_number: str, reason: str) -> None:
        self.sent.append(("staff", key, application_number, reason))

    async def notify_traveler(self, key: str, application_number: str, message: str) -> None:
        self.sent.append(("traveler", key, application_number, message))
