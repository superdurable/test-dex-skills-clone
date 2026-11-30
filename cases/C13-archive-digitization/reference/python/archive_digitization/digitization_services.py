"""Clients of the provided OCR and color correction services (see SERVICES.md).

The clients are blocking and cannot see the handler's cancellation, so each call takes a client
timeout.
"""

from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from datetime import timedelta
from typing import Any


class BoxServiceError(Exception):
    """A failed box call; the Step raises it so Dex retries the box."""


def post_box(
    path: str, reference: str, collection_id: str, box_number: int, timeout: timedelta
) -> dict[str, Any]:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")
    if not base_url:
        raise BoxServiceError("DEX_TEST_SERVICES_URL is not set")
    body = {"reference": reference, "collection_id": collection_id, "box_number": box_number}
    request = urllib.request.Request(
        base_url + path,
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=timeout.total_seconds()) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        raise BoxServiceError(f"POST {path}: HTTP {error.code} {error.read()!r}") from error
    except (urllib.error.URLError, TimeoutError) as error:
        raise BoxServiceError(f"POST {path}: {error}") from error


class OcrService:
    def recognize_box(
        self, reference: str, collection_id: str, box_number: int, timeout: timedelta
    ) -> int:
        """Recognizes one box; the service ignores a repeated reference."""
        response = post_box("/ocr/boxes", reference, collection_id, box_number, timeout)
        return int(response["pages_recognized"])


class ColorCorrectionService:
    def clean_up_box(
        self, reference: str, collection_id: str, box_number: int, timeout: timedelta
    ) -> int:
        """Cleans up one box; the service ignores a repeated reference."""
        response = post_box("/color-correction/boxes", reference, collection_id, box_number, timeout)
        return int(response["pages_cleaned"])
