"""Thin HTTP client for the provided warehouse system (no stand-ins)."""
import json
import os
import urllib.error
import urllib.parse
import urllib.request

TIMEOUT_SECONDS = 20


class WarehouseError(Exception):
    """Any failure of a warehouse call (unavailable, timeout, bad answer). Always retried."""


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def _call(method: str, path: str, body: dict | None = None, query: dict | None = None) -> dict:
    url = _base() + path
    if query:
        url += "?" + urllib.parse.urlencode(query)
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as resp:
            return json.loads(resp.read().decode() or "{}")
    except urllib.error.HTTPError as e:  # 503, 504, ...
        raise WarehouseError(f"{method} {path}: HTTP {e.code}") from e
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as e:
        raise WarehouseError(f"{method} {path}: {e}") from e


def get_stock(warehouse: str, product: str) -> int:
    return int(_call("GET", "/warehouse/stock", query={"warehouse": warehouse, "product": product})["units"])


def write_ledger_note(reference, transfer_id, warehouse, note_type, product, quantity, note):
    body = {"reference": reference, "transfer_id": transfer_id, "warehouse": warehouse,
            "note_type": note_type, "product": product, "quantity": quantity}
    if note:
        body["note"] = note
    return _call("POST", "/warehouse/ledger-notes", body)


def _change(path, reference, transfer_id, warehouse, product, quantity):
    return _call("POST", path, {"reference": reference, "transfer_id": transfer_id,
                                "warehouse": warehouse, "product": product, "quantity": quantity})


def remove_units(reference, transfer_id, warehouse, product, quantity):
    return _change("/warehouse/stock/removals", reference, transfer_id, warehouse, product, quantity)


def add_units(reference, transfer_id, warehouse, product, quantity):
    return _change("/warehouse/stock/additions", reference, transfer_id, warehouse, product, quantity)


def reverse(reference, original_reference, transfer_id):
    return _call("POST", "/warehouse/reversals", {"reference": reference,
                                                  "original_reference": original_reference,
                                                  "transfer_id": transfer_id})
