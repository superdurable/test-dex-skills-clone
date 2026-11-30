import json
import sqlite3
from contextlib import closing
from dataclasses import asdict, replace
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from .flow import OrderState


class SQLiteOutcomeArchive:
    def __init__(self, path: Path) -> None:
        self.path = path
        with closing(self._connect()) as connection, connection:
            connection.execute(
                """CREATE TABLE IF NOT EXISTS order_outcomes (
                    order_number TEXT PRIMARY KEY,
                    state_json TEXT NOT NULL
                )"""
            )

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self.path, timeout=5)

    def get(self, order_number: str) -> OrderState | None:
        with closing(self._connect()) as connection:
            row = connection.execute(
                "SELECT state_json FROM order_outcomes WHERE order_number = ?",
                (order_number,),
            ).fetchone()
        return None if row is None else OrderState(**json.loads(row[0]))

    def record(self, state: OrderState) -> OrderState:
        if state.status == "waiting":
            raise ValueError("Only final outcomes can be archived.")
        with closing(self._connect()) as connection, connection:
            connection.execute(
                """INSERT INTO order_outcomes (order_number, state_json) VALUES (?, ?)
                   ON CONFLICT(order_number) DO NOTHING""",
                (state.purchase_order_number, json.dumps(asdict(state))),
            )
            row = connection.execute(
                "SELECT state_json FROM order_outcomes WHERE order_number = ?",
                (state.purchase_order_number,),
            ).fetchone()
            stored = OrderState(**json.loads(row[0]))
            if replace(stored, fulfilment_number=None) != replace(state, fulfilment_number=None):
                raise ValueError("The archived purchase order has a different decision.")
            if stored.fulfilment_number is None and state.fulfilment_number is not None:
                connection.execute(
                    "UPDATE order_outcomes SET state_json = ? WHERE order_number = ?",
                    (json.dumps(asdict(state)), state.purchase_order_number),
                )
                return state
            return stored


class HttpFulfilmentService:
    def __init__(self, base_url: str | None) -> None:
        self.base_url = base_url
        if base_url is not None:
            parsed = urlsplit(base_url)
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                raise ValueError("DEX_TEST_SERVICES_URL must be an HTTP or HTTPS base URL.")
            self.base_url = base_url.rstrip("/")

    def hand_off(self, order_number: str) -> str:
        if self.base_url is None:
            raise ValueError("Set DEX_TEST_SERVICES_URL before starting the Worker.")
        key = sha256(order_number.encode("utf-8")).hexdigest()
        request = Request(
            f"{self.base_url}/fulfilment/purchase-orders",
            method="POST",
            data=json.dumps({"purchase_order_number": order_number}).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Idempotency-Key": f"purchase-order-{key}",
            },
        )
        with urlopen(request, timeout=10) as response:
            result = json.load(response)
        if not isinstance(result, dict) or result.get("purchase_order_number") != order_number:
            raise ValueError("Fulfilment returned an unexpected purchase order number.")
        number = result.get("fulfilment_number")
        if not isinstance(number, str) or not number.strip():
            raise ValueError("Fulfilment returned no fulfilment number.")
        return number
