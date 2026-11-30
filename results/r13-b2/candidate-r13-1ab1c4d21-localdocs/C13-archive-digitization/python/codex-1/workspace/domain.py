from dataclasses import dataclass
from datetime import timedelta
from enum import Enum
from hashlib import sha256
import json
from typing import TYPE_CHECKING

from dex import AsyncClient, RetryPolicy

if TYPE_CHECKING:
    from digitization import CollectionDigitization
    from service_lane import ArchiveServiceQueue


class Service(str, Enum):
    OCR = "ocr"
    COLOR = "color-correction"

    @property
    def queue_id(self) -> str:
        return f"archive-service-{self.value}"


class Phase(str, Enum):
    QUEUED = "queued"
    PROCESSING = "processing"
    COMPLETED = "completed"
    STOPPED = "stopped"
    FAILED = "failed"

    @property
    def terminal(self) -> bool:
        return self in (Phase.COMPLETED, Phase.STOPPED, Phase.FAILED)


def stable_id(*parts: str | int) -> str:
    return sha256(json.dumps(parts, ensure_ascii=True).encode()).hexdigest()


def collection_flow_id(collection_id: str) -> str:
    return f"archive-collection-{stable_id(collection_id)}"


@dataclass(frozen=True)
class BoxWork:
    collection_id: str
    flow_id: str
    run_id: str
    service: Service
    box_number: int

    @property
    def reference(self) -> str:
        return f"archive-box-{stable_id(self.collection_id, self.service.value, self.box_number)}"

    def request_id(self, action: str) -> str:
        return f"{action}-{stable_id(self.run_id, self.reference)}"


@dataclass(frozen=True)
class BoxResult:
    work: BoxWork
    error: str = ""


class ArchiveLinks:
    """The registered Flow objects and shared Client, set before serving work."""

    client: AsyncClient
    collection: "CollectionDigitization"
    queue: "ArchiveServiceQueue"


# Keeps interrupted dispatch and reporting steps recoverable through extended outages.
DEX_RETRY = RetryPolicy(total_duration=timedelta(days=30))
