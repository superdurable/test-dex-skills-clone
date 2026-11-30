"""Wiring shared by the Flows: injected after construction (Client needs the Registry)."""
from __future__ import annotations

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any

from adoption.visit_service import VisitService


@dataclass
class Services:
    visits: VisitService
    client: Any = None  # dex.AsyncClient, set by the composition module
    # Reports a finished visit to the application that started it (set by the composition module).
    report_visit: Callable[[Any], Awaitable[None]] | None = field(default=None)
