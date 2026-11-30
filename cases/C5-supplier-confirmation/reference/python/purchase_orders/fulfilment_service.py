"""Client for the provided fulfilment service at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.request


class FulfilmentServiceClient:
    def __init__(self, timeout_seconds: float = 30.0) -> None:
        self.timeout_seconds = timeout_seconds

    def hand_over(self, purchase_order_number: str) -> str:
        """Hands a confirmed purchase order to fulfilment and returns the fulfilment number.

        Any HTTP error raises, so the calling Step retries.
        """
        # Read at call time so that importing the Flow needs no environment.
        url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/fulfilment/purchase-orders"
        request = urllib.request.Request(
            url,
            data=json.dumps({"purchase_order_number": purchase_order_number}).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
            return json.load(response)["fulfilment_number"]
