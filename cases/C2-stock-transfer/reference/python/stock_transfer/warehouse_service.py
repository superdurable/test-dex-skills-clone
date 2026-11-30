"""Client for the provided warehouse system at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import json
import os
import urllib.parse
import urllib.request
from typing import Any

WRITE_DISPATCH_NOTE = "write-dispatch-note"
REMOVE_SOURCE_UNITS = "remove-source-units"
WRITE_ARRIVAL_NOTE = "write-arrival-note"
ADD_DESTINATION_UNITS = "add-destination-units"


class WarehouseServiceClient:
    def __init__(self, timeout_seconds: float = 60.0) -> None:
        self.timeout_seconds = timeout_seconds

    def has_units(self, warehouse: str, product: str, quantity: int) -> bool:
        """Returns whether the warehouse holds at least the quantity of the product."""
        query = urllib.parse.urlencode({"warehouse": warehouse, "product": product})
        stock = self._call("GET", f"/warehouse/stock?{query}", None)
        return int(stock["units"]) >= quantity

    def apply_operation(
        self,
        operation: str,
        reference: str,
        transfer_id: str,
        warehouse: str,
        product: str,
        quantity: int,
        note: str = "",
    ) -> None:
        """Applies an operation once per reference.

        An outage (HTTP 503), a timeout (HTTP 504 or no answer), or any other HTTP error raises,
        so the calling Step retries with the same reference.
        """
        body: dict[str, Any] = {
            "reference": reference,
            "transfer_id": transfer_id,
            "warehouse": warehouse,
            "product": product,
            "quantity": quantity,
        }
        if operation in (WRITE_DISPATCH_NOTE, WRITE_ARRIVAL_NOTE):
            body["note_type"] = "dispatch" if operation == WRITE_DISPATCH_NOTE else "arrival"
            body["note"] = note
            self._call("POST", "/warehouse/ledger-notes", body)
        elif operation == REMOVE_SOURCE_UNITS:
            self._call("POST", "/warehouse/stock/removals", body)
        elif operation == ADD_DESTINATION_UNITS:
            self._call("POST", "/warehouse/stock/additions", body)
        else:
            raise ValueError(f"unknown warehouse operation {operation}")

    def undo_operation(
        self, operation: str, applied_reference: str, undo_reference: str, transfer_id: str
    ) -> None:
        """Reverses an operation once per undo reference; the warehouse system does nothing if
        the operation was never applied. HTTP errors raise, so the calling Step retries.
        """
        self._call(
            "POST",
            "/warehouse/reversals",
            {
                "reference": undo_reference,
                "original_reference": applied_reference,
                "transfer_id": transfer_id,
            },
        )

    def _call(self, method: str, path: str, body: dict[str, Any] | None) -> dict[str, Any]:
        # Read at call time so that importing the Flow needs no environment.
        url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/") + path
        request = urllib.request.Request(
            url,
            data=None if body is None else json.dumps(body).encode(),
            headers={"Content-Type": "application/json"},
            method=method,
        )
        with urllib.request.urlopen(request, timeout=self.timeout_seconds) as response:
            return json.load(response)
