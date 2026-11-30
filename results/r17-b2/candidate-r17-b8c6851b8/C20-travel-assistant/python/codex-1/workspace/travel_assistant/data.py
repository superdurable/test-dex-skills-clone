from contextlib import closing
from dataclasses import asdict, dataclass, field
import json
from pathlib import Path
import sqlite3


MODELS = ("fast", "careful")
HISTORY_LIMIT = 40
RECENT_TARGET = 16


@dataclass(frozen=True)
class Message:
    text: str


@dataclass(frozen=True)
class Record:
    sequence: int
    turn_id: str
    role: str
    text: str
    model: str = ""
    request_id: str = ""
    tool: str = ""
    arguments: dict[str, str] = field(default_factory=dict)
    status: str = ""


@dataclass(frozen=True)
class Tool:
    request_id: str
    call_id: str
    name: str
    arguments: dict[str, str]


@dataclass(frozen=True)
class Turn:
    id: str
    model: str
    tool: Tool | None = None


@dataclass(frozen=True)
class Approval:
    request_id: str
    approved: bool


@dataclass(frozen=True)
class Action:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class Snapshot:
    model: str
    phase: str
    active_turn: Turn | None
    approval: Tool | None
    queued: list[Message]
    history_through: int


@dataclass(frozen=True)
class PageRequest:
    before: int = 0
    limit: int = 30


@dataclass(frozen=True)
class Page:
    messages: list[Record]
    next_before: int | None
    history_through: int


@dataclass(frozen=True)
class Live:
    turn_id: str
    generation: str
    kind: str
    text: str = ""
    offset: int = 0


@dataclass
class Conversation:
    model: str = "fast"
    phase: str = "idle"
    turn: Turn | None = None
    queued: list[Message] = field(default_factory=list)
    recent: list[Record] = field(default_factory=list)
    summary: str = ""
    archived_through: int = 0
    next_sequence: int = 1

    def append(self, role: str, text: str, *, tool: Tool | None = None, status: str = "") -> None:
        assert self.turn is not None
        self.recent.append(Record(
            self.next_sequence, self.turn.id, role, text, self.turn.model,
            tool.request_id if tool else "", tool.name if tool else "",
            tool.arguments if tool else {}, status,
        ))
        self.next_sequence += 1


class Archive:
    """Immutable transcript rows scoped to a Dex run."""

    def __init__(self, path: Path):
        self.path = path

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(self.path, timeout=5)

    def initialize(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db, db:
            db.execute("PRAGMA journal_mode = WAL")
            db.execute("""
                CREATE TABLE IF NOT EXISTS transcript (
                    run_id TEXT NOT NULL,
                    sequence INTEGER NOT NULL,
                    payload TEXT NOT NULL,
                    PRIMARY KEY (run_id, sequence)
                ) WITHOUT ROWID
            """)

    def write(self, run_id: str, records: list[Record]) -> None:
        rows = [(run_id, r.sequence, json.dumps(asdict(r))) for r in records]
        with closing(self._connect()) as db, db:
            db.executemany("INSERT OR IGNORE INTO transcript VALUES (?, ?, ?)", rows)

    def read(self, run_id: str, before: int, limit: int) -> list[Record]:
        with closing(self._connect()) as db, db:
            rows = db.execute("""
                SELECT payload FROM transcript
                WHERE run_id = ? AND sequence < ?
                ORDER BY sequence DESC LIMIT ?
            """, (run_id, before, limit)).fetchall()
        return [Record(**json.loads(payload)) for (payload,) in rows]
