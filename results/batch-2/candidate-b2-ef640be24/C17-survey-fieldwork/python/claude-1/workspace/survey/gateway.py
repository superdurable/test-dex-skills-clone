"""Late-bound wiring: Flows call each other through the Client, which needs the Registry."""

from dataclasses import dataclass
from typing import Any

from dex import AsyncClient


@dataclass
class Gateway:
    client: AsyncClient | None = None
    study_flow: Any = None
    fieldwork_flow: Any = None
