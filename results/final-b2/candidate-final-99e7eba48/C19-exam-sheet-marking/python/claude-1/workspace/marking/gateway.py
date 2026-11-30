"""Late-bound wiring: Flows need the Client and each other, the Client needs the Registry."""
from typing import Any


class Gateway:
    def __init__(self) -> None:
        self.client: Any = None
        self.session_flow: Any = None
        self.grading_flow: Any = None
