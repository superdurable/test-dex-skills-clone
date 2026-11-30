"""Terminal purchase order records, retained beyond Dex run retention."""

import json
import sqlite3
from contextlib import closing
from pathlib import Path


class OrderArchive:
    def __init__(self, path: Path) -> None:
        self.path = path

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                """CREATE TABLE IF NOT EXISTS purchase_orders (
                    purchase_order_number TEXT PRIMARY KEY,
                    record TEXT NOT NULL
                )"""
            )

    def read(self, number: str) -> dict | None:
        if not self.path.exists():
            return None
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute(
                "SELECT record FROM purchase_orders WHERE purchase_order_number = ?", (number,)
            ).fetchone()
        return json.loads(row[0]) if row else None

    def record(self, number: str, record: dict) -> None:
        payload = json.dumps(record, sort_keys=True)
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT INTO purchase_orders VALUES (?, ?) ON CONFLICT DO NOTHING",
                (number, payload),
            )
            existing = db.execute(
                "SELECT record FROM purchase_orders WHERE purchase_order_number = ?", (number,)
            ).fetchone()
            if existing[0] != payload:
                raise ValueError(f"Conflicting archived outcome for {number}")
