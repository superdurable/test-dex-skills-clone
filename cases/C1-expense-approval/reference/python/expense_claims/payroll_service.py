"""Client for the provided payroll service at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.request


class PayrollServiceClient:
    def __init__(self, timeout_seconds: float = 60.0) -> None:
        self.timeout_seconds = timeout_seconds

    def reimburse(self, claim_number: str, employee: str, amount_usd: float, reference: str) -> str:
        """Pays a claim once per reference and returns the payroll payment number.

        An outage (HTTP 503), a timeout (HTTP 504 or no answer), or any other HTTP error raises,
        so the calling Step retries with the same reference.
        """
        # Read at call time so that importing the Flow needs no environment.
        url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + "/payroll/payments"
        body = {
            "reference": reference,
            "claim_number": claim_number,
            "employee": employee,
            "amount_usd": amount_usd,
        }
        request = urllib.request.Request(
            url,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
            return json.load(response)["payment_number"]
