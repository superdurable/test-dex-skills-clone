"""Stand-ins for external services. They return fixed results; nothing is called for real."""
from dataclasses import dataclass


@dataclass(frozen=True)
class SmsReceipt:
    accepted: bool
    gateway_message_id: str


def send_sms(phone: str, text: str, reference: str) -> SmsReceipt:
    """SMS gateway stub. The real gateway drops repeats of the same `reference`."""
    return SmsReceipt(accepted=True, gateway_message_id=f"gw-{reference}")
