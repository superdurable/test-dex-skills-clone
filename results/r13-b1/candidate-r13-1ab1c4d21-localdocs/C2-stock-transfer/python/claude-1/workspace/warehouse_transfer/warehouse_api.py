"""Thin HTTP client for the provided warehouse system. Any non-200 raises, so Dex retries."""
import json
import os
import urllib.error
import urllib.parse
import urllib.request


class WarehouseError(Exception):
    pass


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def _call(method: str, path: str, body: dict | None = None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(_base() + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:  # 503 / 504 / other
        raise WarehouseError(f"{path}: HTTP {e.code}") from e
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise WarehouseError(f"{path}: {e}") from e


def get_stock(warehouse: str, product: str) -> int:
    q = urllib.parse.urlencode({"warehouse": warehouse, "product": product})
    return int(_call("GET", f"/warehouse/stock?{q}")["units"])


def write_note(reference, transfer_id, warehouse, note_type, product, quantity, note):
    body = {"reference": reference, "transfer_id": transfer_id, "warehouse": warehouse,
            "note_type": note_type, "product": product, "quantity": quantity}
    if note:
        body["note"] = note
    return _call("POST", "/warehouse/ledger-notes", body)


def remove_units(reference, transfer_id, warehouse, product, quantity):
    return _call("POST", "/warehouse/stock/removals", {
        "reference": reference, "transfer_id": transfer_id, "warehouse": warehouse,
        "product": product, "quantity": quantity})


def add_units(reference, transfer_id, warehouse, product, quantity):
    return _call("POST", "/warehouse/stock/additions", {
        "reference": reference, "transfer_id": transfer_id, "warehouse": warehouse,
        "product": product, "quantity": quantity})


def reverse(reference, original_reference, transfer_id):
    return _call("POST", "/warehouse/reversals", {
        "reference": reference, "original_reference": original_reference,
        "transfer_id": transfer_id})
