"""Client for the provided render service at DEX_TEST_SERVICES_URL."""

import json
import os
import urllib.request
from dataclasses import dataclass


@dataclass(frozen=True)
class Photo:
    photo_id: str
    print_size: str
    paper_type: str


@dataclass(frozen=True)
class RenderResult:
    photo_id: str
    rendered_file: str


class RenderServiceClient:
    def __init__(self, timeout_seconds: float = 7 * 60) -> None:
        # Above the documented few minutes per photo, so a slow render is not cut short.
        self.timeout_seconds = timeout_seconds

    def render(self, order_number: str, photo: Photo) -> RenderResult:
        """Renders one photo and returns its result.

        A failed render (HTTP 503) or any other HTTP error raises, so the calling Step retries.
        """
        # Read at call time so that importing the Flow needs no environment.
        url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/render/photos"
        body = {
            "order_number": order_number,
            "photo_id": photo.photo_id,
            "print_size": photo.print_size,
            "paper_type": photo.paper_type,
        }
        request = urllib.request.Request(
            url,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
            result = json.load(response)
        return RenderResult(photo_id=result["photo_id"], rendered_file=result["rendered_file"])
