"""A minimal controller: start reminders, record a refill or STOP, and read what pharmacists see."""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    Registry,
    StartFlowOptions,
    open_blob_cache,
)

from refill_reminders.refill_reminder_flow import (
    ENDED_BY,
    REMINDERS_SENT,
    UNREADABLE_REMINDER_TIME,
    RefillReminderFlow,
    ReminderTurn,
)
from refill_reminders.sms_gateway import SmsGateway


@dataclass(frozen=True)
class FilledPrescription:
    prescription_id: str
    patient_phone: str
    # Local time and zone as the partner pharmacy entered it.
    first_reminder_at: str


@dataclass(frozen=True)
class ReminderStatus:
    reminders_sent: int
    ended_by: str | None
    unreadable_time: bool


def refill_flow_id(prescription_id: str) -> str:
    return f"refill-{prescription_id}"


class RefillReminderController:
    def __init__(self, client: Client, flow: RefillReminderFlow) -> None:
        self.client = client
        self.flow = flow

    def start_reminders(self, prescription: FilledPrescription) -> str:
        """Starts one run per prescription; a repeated start attaches to the same run."""
        flow_id = refill_flow_id(prescription.prescription_id)
        self.client.start_flow(
            self.flow,
            flow_id,
            ReminderTurn(
                patient_phone=prescription.patient_phone,
                first_reminder_at=prescription.first_reminder_at,
            ),
            StartFlowOptions(
                request_id=f"start-{flow_id}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )
        return flow_id

    def record_refill(self, prescription_id: str) -> str:
        return self._invoke_patient_action(self.flow.record_refill, prescription_id)

    def opt_out_of_reminders(self, prescription_id: str) -> str:
        """The patient replied STOP."""
        return self._invoke_patient_action(self.flow.opt_out_of_reminders, prescription_id)

    def read_reminder_status(self, prescription_id: str) -> ReminderStatus:
        values = self.client.get_attributes(
            refill_flow_id(prescription_id), REMINDERS_SENT, ENDED_BY, UNREADABLE_REMINDER_TIME
        )
        return ReminderStatus(
            reminders_sent=values.get(REMINDERS_SENT, 0),
            ended_by=values.get(ENDED_BY),
            unreadable_time=values.get(UNREADABLE_REMINDER_TIME, False),
        )

    def _invoke_patient_action(self, action: Callable[..., None], prescription_id: str) -> str:
        """A refill or STOP after the reminders ended changes nothing; report it instead of failing."""
        try:
            self.client.invoke_rpc(action, refill_flow_id(prescription_id))
        except FlowNotActiveOrNotFoundError:
            return "reminders-already-ended"
        return "recorded"


def new_refill_reminder_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> RefillReminderController:
    flow = RefillReminderFlow(SmsGateway())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/refill-reminders", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return RefillReminderController(client, flow)


def run_refill_reminder_demo(controller: RefillReminderController) -> None:
    """Walks through every user action: a readable and an unreadable time, a refill, and a STOP."""
    controller.start_reminders(
        FilledPrescription("rx-1001", "+4915100000001", "2026-12-01 09:00 Europe/Berlin")
    )
    controller.start_reminders(
        FilledPrescription("rx-1002", "+4915100000002", "next tuesday morning")
    )
    controller.record_refill("rx-1001")
    controller.opt_out_of_reminders("rx-1002")
    for prescription_id in ("rx-1001", "rx-1002"):
        print(prescription_id, controller.read_reminder_status(prescription_id))
