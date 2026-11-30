"""Business types shared by the study Flow, the fieldwork Flow, and the controller."""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import asdict, dataclass, field
from datetime import timedelta

MIN_PANELS = 2
MAX_PANELS = 500

# Every fieldwork ends on its own after 30 days.
FIELDWORK_TIMEOUT = timedelta(days=30)

FIELDWORK_FLOW_TYPE = "FieldworkFlow"

# Fieldwork record statuses that are not a terminal Flow status.
# The study has not decided the start yet.
FIELDWORK_PENDING = "pending"
# The study started or claimed this run and has not seen it end.
FIELDWORK_STARTED = "started"
# Another request owns the number: an admission failure that never counts toward the quorum.
FIELDWORK_REJECTED = "rejected"
# The claimed run can no longer be read.
FIELDWORK_UNAVAILABLE = "unavailable"
# The study asked the claimed run to stop when it closed.
FIELDWORK_STOPPED_AT_CLOSE = "stopped"
# The claimed run is on the committed stop list of a closing study.
FIELDWORK_STOPPING = "stopping"


@dataclass(frozen=True)
class TrackingIntervals:
    """How the study reads a fieldwork that has not been seen to end."""

    # The normal interval between reads; it catches failures, timeouts, and stops.
    reconcile: timedelta = timedelta(hours=1)
    # The shorter interval after a report arrived while the fieldwork still ran.
    confirm: timedelta = timedelta(seconds=30)


@dataclass(frozen=True)
class SurveyStudy:
    study_number: str = field(metadata={"dex_json_name": "studyNumber"})
    questionnaire: str
    kind: str  # "full" or "quick"
    panel_ids: list[str] = field(default_factory=list, metadata={"dex_json_name": "panelIds"})


@dataclass(frozen=True)
class FieldworkRequest:
    """The start input of one fieldwork and its persisted business identity.

    Its Flow ID is ``fieldwork_number``.
    """

    fieldwork_number: str = field(metadata={"dex_json_name": "fieldworkNumber"})
    questionnaire: str
    panel_id: str = field(metadata={"dex_json_name": "panelId"})
    # The study to report to; empty when another team started the fieldwork.
    study_flow_id: str = field(
        default="", metadata={"dex_json_name": "studyFlowId", "dex_json_omit_default": True}
    )


@dataclass(frozen=True)
class FieldworkResult:
    fieldwork_number: str = field(metadata={"dex_json_name": "fieldworkNumber"})
    panel_id: str = field(metadata={"dex_json_name": "panelId"})
    response_count: int = field(metadata={"dex_json_name": "responseCount"})


@dataclass(frozen=True)
class PendingFieldworkReport:
    """The result a fieldwork still has to send to its study."""

    result: FieldworkResult
    study_flow_id: str = field(
        default="", metadata={"dex_json_name": "studyFlowId", "dex_json_omit_default": True}
    )


@dataclass(frozen=True)
class FieldworkReport:
    """What a fieldwork run sends to its study before it completes."""

    fieldwork_number: str = field(metadata={"dex_json_name": "fieldworkNumber"})
    run_id: str = field(metadata={"dex_json_name": "runId"})
    response_count: int = field(metadata={"dex_json_name": "responseCount"})


@dataclass(frozen=True)
class FieldworkRecord:
    """The study's record of one fieldwork, keyed by its fieldwork number.

    ``run_id`` is the claimed run. A report only caches ``response_count``; a read of the
    claimed run fills the terminal ``status``.
    """

    panel_id: str = field(metadata={"dex_json_name": "panelId"})
    status: str
    run_id: str = field(
        default="", metadata={"dex_json_name": "runId", "dex_json_omit_default": True}
    )
    response_count: int | None = field(default=None, metadata={"dex_json_name": "responseCount"})


@dataclass(frozen=True)
class TrackedFieldwork:
    """The input of the Step that tracks one claimed fieldwork run."""

    fieldwork_number: str = field(metadata={"dex_json_name": "fieldworkNumber"})
    run_id: str = field(metadata={"dex_json_name": "runId"})
    # True after a report arrived while the run still ran.
    confirm_soon: bool = field(
        default=False, metadata={"dex_json_name": "confirmSoon", "dex_json_omit_default": True}
    )


@dataclass(frozen=True)
class FieldworkStartResult:
    """What the unlocked start Step found: the run to claim, or none."""

    request: FieldworkRequest
    # The started or matching run; empty when another request owns the number.
    run_id: str = field(
        default="", metadata={"dex_json_name": "runId", "dex_json_omit_default": True}
    )


@dataclass(frozen=True)
class FieldworkEndObservation:
    """A terminal state the unlocked tracking Step read for a claimed run."""

    fieldwork_number: str = field(metadata={"dex_json_name": "fieldworkNumber"})
    run_id: str = field(metadata={"dex_json_name": "runId"})
    ended: FieldworkRecord


@dataclass(frozen=True)
class FieldworkStopItem:
    """One claimed fieldwork on a closing study's stop list, with its record."""

    fieldwork_number: str = field(metadata={"dex_json_name": "fieldworkNumber"})
    record: FieldworkRecord


@dataclass(frozen=True)
class FieldworkStopList:
    """The committed stop list, or the outcomes after the stops."""

    items: list[FieldworkStopItem] = field(default_factory=list)


@dataclass(frozen=True)
class AdmissionWait:
    """The input of the Step that waits for every start decision."""

    kind: str
    panel_count: int = field(metadata={"dex_json_name": "panelCount"})


@dataclass(frozen=True)
class QuorumWait:
    """The input of the Step that closes a study."""

    # Ended admitted fieldwork: all of it for a full study, and half of the panels (rounded up,
    # at most the admitted count) for a quick one.
    ended_needed: int = field(metadata={"dex_json_name": "endedNeeded"})


@dataclass(frozen=True)
class EndedPanel:
    """One panel whose fieldwork ended: with a response count, or failed."""

    panel_id: str = field(metadata={"dex_json_name": "panelId"})
    fieldwork_number: str = field(metadata={"dex_json_name": "fieldworkNumber"})
    # completed, failed, canceled, terminated, or unavailable.
    status: str
    failed: bool
    response_count: int | None = field(default=None, metadata={"dex_json_name": "responseCount"})


@dataclass(frozen=True)
class StudyReport:
    study_number: str = field(metadata={"dex_json_name": "studyNumber"})
    kind: str
    closed: bool = False
    ended_panels: list[EndedPanel] = field(
        default_factory=list, metadata={"dex_json_name": "endedPanels"}
    )
    stopped_fieldwork_numbers: list[str] = field(
        default_factory=list, metadata={"dex_json_name": "stoppedFieldworkNumbers"}
    )
    # Numbers that could not be started because another request owns them.
    rejected_fieldwork_numbers: list[str] = field(
        default_factory=list, metadata={"dex_json_name": "rejectedFieldworkNumbers"}
    )


@dataclass(frozen=True)
class StopFieldworkRequest:
    """Asks one specific fieldwork run to end through its own Steps."""

    # The run to stop; any other run under the same fieldwork number ignores the request.
    run_id: str = field(metadata={"dex_json_name": "runId"})
    reason: str
    # The stopping study's stop Request ID; the run records it with the stop.
    stop_source: str = field(default="", metadata={"dex_json_name": "stopSource"})


def fieldwork_stop_source(study_flow_id: str, run_id: str) -> str:
    """Returns the stop Request ID a study uses for one claimed run."""
    return f"stop:{study_flow_id}:{run_id}"


def fieldwork_number_of(study_number: str, panel_id: str) -> str:
    """The fieldwork number of one panel of a study; it is the fieldwork's Flow ID.

    The prefix is the study number's length in UTF-8 bytes, so ("A-B", "C") and ("A", "B-C")
    differ.
    """
    return f"fieldwork-{len(study_number.encode('utf-8'))}-{study_number}-{panel_id}"


def fieldwork_assignment_key(request: FieldworkRequest) -> str:
    """The searchable business identity of one fieldwork request; every start writes it."""
    return request_id_of("assignment", asdict(request))


def quorum_of(panel_count: int) -> int:
    return math.ceil(panel_count / 2)


def fieldwork_requests(study_flow_id: str, study: SurveyStudy) -> list[FieldworkRequest]:
    return [
        FieldworkRequest(
            fieldwork_number=fieldwork_number_of(study.study_number, panel_id),
            questionnaire=study.questionnaire,
            panel_id=panel_id,
            study_flow_id=study_flow_id,
        )
        for panel_id in study.panel_ids
    ]


def request_id_of(purpose: str, *parts: object) -> str:
    """Derives a start Request ID from the complete start request.

    A retried start sends the same ID; any other request for the same Flow ID sends another.
    """
    encoded = json.dumps([purpose, *parts], separators=(",", ":"), sort_keys=True)
    return f"{purpose}:" + hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def fieldwork_start_request_id(request: FieldworkRequest) -> str:
    """Binds the start Request ID to the whole fieldwork start."""
    return request_id_of(
        "start-fieldwork",
        FIELDWORK_FLOW_TYPE,
        asdict(request),
        int(FIELDWORK_TIMEOUT.total_seconds()),
        "disallow",
    )
