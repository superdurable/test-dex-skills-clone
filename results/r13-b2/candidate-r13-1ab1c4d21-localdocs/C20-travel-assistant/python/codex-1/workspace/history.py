"""Immutable completed turns and keyset pagination."""
import json
import sqlite3
from contextlib import closing
from dataclasses import asdict
from pathlib import Path

from records import Turn

# Turn and entry index fit in a sortable cursor without counting earlier rows.
CURSOR_STRIDE = 100
MAX_PAGE = 100


class History:
    def __init__(self, path: Path):
        self.path = path

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=5)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous = FULL")
        return db

    def prepare(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.execute("PRAGMA journal_mode = WAL")
            db.execute("""
                CREATE TABLE IF NOT EXISTS transcript (
                    conversation TEXT NOT NULL,
                    sequence INTEGER NOT NULL,
                    turn_id TEXT NOT NULL,
                    message_id TEXT NOT NULL,
                    entry TEXT NOT NULL,
                    PRIMARY KEY (conversation, sequence)
                ) WITHOUT ROWID
            """)

    def save(self, conversation: str, turn: Turn) -> None:
        if not 0 < len(turn.entries) < CURSOR_STRIDE:
            raise ValueError("Unexpected number of entries in a turn.")
        first = turn.number * CURSOR_STRIDE
        rows = [
            (first + offset, turn.turn_id, turn.message_id, json.dumps(asdict(entry), sort_keys=True))
            for offset, entry in enumerate(turn.entries)
        ]
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            existing = db.execute("""
                SELECT sequence, turn_id, message_id, entry FROM transcript
                WHERE conversation = ? AND sequence >= ? AND sequence < ? ORDER BY sequence
            """, (conversation, first, first + CURSOR_STRIDE)).fetchall()
            if existing:
                if [tuple(row) for row in existing] != rows:
                    raise ValueError("A different turn already occupies this archive position.")
                return
            db.executemany("INSERT INTO transcript VALUES (?, ?, ?, ?, ?)",
                           [(conversation, *row) for row in rows])

    def page(
        self, conversation: str, archived_turns: int, limit: int = 30, before: int | None = None,
    ) -> dict:
        if not 1 <= limit <= MAX_PAGE:
            raise ValueError(f"History page size must be between 1 and {MAX_PAGE}.")
        if before is not None and before < 1:
            raise ValueError("History cursor must be positive.")
        ceiling = (archived_turns + 1) * CURSOR_STRIDE
        if before is not None:
            ceiling = min(before, ceiling)
        with closing(self._connect()) as db:
            rows = db.execute("""
                SELECT sequence, turn_id, message_id, entry FROM transcript
                WHERE conversation = ? AND sequence < ?
                ORDER BY sequence DESC LIMIT ?
            """, (conversation, ceiling, limit + 1)).fetchall()
        entries = [
            dict(json.loads(row["entry"]), sequence=row["sequence"], turn_id=row["turn_id"],
                 message_id=row["message_id"])
            for row in reversed(rows[:limit])
        ]
        return {"entries": entries, "next_before": entries[0]["sequence"] if len(rows) > limit else None}
