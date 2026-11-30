"""External services, replaced by functions that return fixed results."""
from __future__ import annotations


class GatewayTimeout(Exception):
    """The SMS gateway timed out; the message may or may not have been sent."""


def send_sms(phone: str, text: str, reference: str) -> str:
    """Stand-in for the SMS gateway.

    The real gateway drops repeats that carry the same `reference`, so a retry
    after a timeout never produces a second text. Returns a fixed result.
    """
    return "accepted"
