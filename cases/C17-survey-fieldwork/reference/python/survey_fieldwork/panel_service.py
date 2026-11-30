"""Client of the provided panel service (see SERVICES.md): start, status, and stop of fieldwork."""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from survey_fieldwork.survey_models import FieldworkRequest

# The panel service answers in seconds; the client timeout only guards a hung connection.
PANEL_CALL_TIMEOUT_SECONDS = 30

PANEL_STATUS_RUNNING = "running"
PANEL_STATUS_COMPLETED = "completed"
PANEL_STATUS_FAILED = "failed"


class PanelServiceError(Exception):
    """The panel call failed; the Step raises it so Dex retries the call."""


@dataclass(frozen=True)
class PanelFieldworkStatus:
    status: str
    response_count: int | None = None


class PanelService:
    def start_fieldwork(self, request: FieldworkRequest, reference: str) -> None:
        """Starts the panel's fieldwork; a repeated start with the same reference is one start."""
        self._call(
            "POST",
            "/panel/fieldwork",
            {
                "reference": reference,
                "fieldwork_number": request.fieldwork_number,
                "panel_id": request.panel_id,
                "questionnaire": request.questionnaire,
            },
        )

    def read_fieldwork_status(self, fieldwork_number: str) -> PanelFieldworkStatus:
        """Returns running, completed with the response count, failed, or stopped."""
        answer = self._call("GET", f"/panel/fieldwork/{quote(fieldwork_number, safe='')}", None)
        count = answer.get("response_count")
        return PanelFieldworkStatus(str(answer["status"]), int(count) if count is not None else None)

    def stop_fieldwork(self, fieldwork_number: str) -> None:
        """Stops running fieldwork, which ends its payments; ended fieldwork is left as it is."""
        self._call("POST", f"/panel/fieldwork/{quote(fieldwork_number, safe='')}/stop", {})

    def _call(self, method: str, path: str, body: dict[str, Any] | None) -> dict[str, Any]:
        base_url = os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")
        if not base_url:
            raise PanelServiceError("DEX_TEST_SERVICES_URL is not set")
        http_request = urllib.request.Request(
            base_url + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json"},
            method=method,
        )
        try:
            with urllib.request.urlopen(http_request, timeout=PANEL_CALL_TIMEOUT_SECONDS) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise PanelServiceError(f"{method} {path}: HTTP {error.code} {error.read()!r}") from error
        except (urllib.error.URLError, TimeoutError) as error:
            raise PanelServiceError(f"{method} {path}: {error}") from error
