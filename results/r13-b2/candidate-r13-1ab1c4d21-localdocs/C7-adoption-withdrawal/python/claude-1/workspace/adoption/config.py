import os
from dataclasses import dataclass
from typing import Any


def services_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def dex_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:28801")


class ClientRef:
    """Late-bound Dex client so Flows (built before the Registry) can use it."""

    def __init__(self) -> None:
        self.client: Any = None

    def get(self) -> Any:
        return self.client
