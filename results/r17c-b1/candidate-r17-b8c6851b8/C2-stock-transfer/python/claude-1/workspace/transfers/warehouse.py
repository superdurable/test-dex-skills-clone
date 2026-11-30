"""HTTP client for the provided warehouse system. Any non-200 raises, so Dex retries."""
import os

import requests

TIMEOUT = 15


class WarehouseError(Exception):
    pass


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def _post(path: str, body: dict) -> dict:
    try:
        r = requests.post(_base() + path, json=body, timeout=TIMEOUT)
    except requests.RequestException as e:
        raise WarehouseError(f"{path}: {e}") from e
    if r.status_code != 200:
        raise WarehouseError(f"{path}: HTTP {r.status_code} {r.text[:200]}")
    return r.json()


def get_stock(warehouse: str, product: str) -> int:
    try:
        r = requests.get(_base() + "/warehouse/stock",
                         params={"warehouse": warehouse, "product": product}, timeout=TIMEOUT)
    except requests.RequestException as e:
        raise WarehouseError(f"stock: {e}") from e
    if r.status_code != 200:
        raise WarehouseError(f"stock: HTTP {r.status_code} {r.text[:200]}")
    return int(r.json()["units"])


def write_note(reference, transfer_id, warehouse, note_type, product, quantity, note):
    body = {"reference": reference, "transfer_id": transfer_id, "warehouse": warehouse,
            "note_type": note_type, "product": product, "quantity": quantity}
    if note:
        body["note"] = note
    return _post("/warehouse/ledger-notes", body)


def remove_units(reference, transfer_id, warehouse, product, quantity):
    return _post("/warehouse/stock/removals", {"reference": reference, "transfer_id": transfer_id,
                 "warehouse": warehouse, "product": product, "quantity": quantity})


def add_units(reference, transfer_id, warehouse, product, quantity):
    return _post("/warehouse/stock/additions", {"reference": reference, "transfer_id": transfer_id,
                 "warehouse": warehouse, "product": product, "quantity": quantity})


def reverse(reference, original_reference, transfer_id):
    return _post("/warehouse/reversals", {"reference": reference,
                 "original_reference": original_reference, "transfer_id": transfer_id})
