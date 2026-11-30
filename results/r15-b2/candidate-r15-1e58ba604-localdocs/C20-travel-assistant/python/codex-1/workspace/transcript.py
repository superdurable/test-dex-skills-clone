import json
import os
import sqlite3
from contextlib import closing
from dataclasses import asdict
from pathlib import Path

from travel_types import Entry


def state_directory() -> Path:
    path = Path(os.environ.get("TRAVEL_STATE_DIR", ".travel")).resolve()
    path.mkdir(parents=True, exist_ok=True)
    return path


class Transcript:
    def __init__(self, path: Path):
        self.path = path

    def initialize(self) -> None:
        with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
            db.execute("PRAGMA journal_mode=WAL")
            db.execute("""
                CREATE TABLE IF NOT EXISTS transcript (
                    run_id TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    turn_id TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    PRIMARY KEY (run_id, seq)
                ) WITHOUT ROWID
                """)

    def append(self, run_id: str, turn_id: str, after: int, entries: list[Entry]) -> None:
        records = [
            (run_id, seq, turn_id, json.dumps(asdict(entry), sort_keys=True))
            for seq, entry in enumerate(entries, start=after + 1)
        ]
        with closing(sqlite3.connect(self.path, timeout=10)) as db, db:
            db.executemany("INSERT OR IGNORE INTO transcript VALUES (?, ?, ?, ?)", records)
            stored = db.execute(
                "SELECT run_id, seq, turn_id, payload FROM transcript "
                "WHERE run_id = ? AND seq > ? AND seq <= ? ORDER BY seq",
                (run_id, after, after + len(records)),
            ).fetchall()
            if stored != records:
                raise ValueError("Transcript sequence conflicts with an existing turn")

    def read(self, run_id: str, after: int, through: int, limit: int) -> list[dict]:
        if through <= after:
            return []
        with closing(sqlite3.connect(self.path, timeout=10)) as db:
            rows = db.execute(
                "SELECT seq, turn_id, payload FROM transcript "
                "WHERE run_id = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT ?",
                (run_id, after, through, limit),
            ).fetchall()
        if len(rows) != min(limit, through - after):
            raise ValueError("The transcript database is missing committed history")
        return [
            {"seq": seq, "turn_id": turn_id, **json.loads(payload)}
            for seq, turn_id, payload in rows
        ]
