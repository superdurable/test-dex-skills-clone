"""A minimal controller: start an application, choose a pickup slot, and read the application screen."""

from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowTimeoutHandlerOptions,
    FlowTimeoutPolicy,
    LongPollTimeoutError,
    Registry,
    RetryPolicy,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerInvocationError,
    open_blob_cache,
)

from visa_filing.consulate_portal import ConsulatePortal, NotificationService
from visa_filing.visa_application_flow import (
    APPLICATION_DEADLINE,
    APPLICATION_NOT_AWAITING_PICKUP_SLOT_ERROR_TYPE,
    APPLICATION_STATUS,
    AWAITING_PICKUP_SLOT,
    CASE_NUMBER,
    CHECK_STATUS,
    CHECK_STATUS_CHANGES,
    IN_SECURITY_CHECK,
    PICKUP_SLOT,
    VISA_APPLICATION,
    CheckStatusChange,
    PickupSlotChoice,
    VisaApplication,
    VisaApplicationFlow,
)

STREAM_LONG_POLL = timedelta(seconds=20)


@dataclass(frozen=True)
class ApplicationScreen:
    status: str | None
    case_number: str | None
    # The committed check status; every observed change is committed.
    check_status: str | None
    pickup_slot: str | None
    # Pass to read_next_check_status_change to follow later changes.
    resume_token: str


@dataclass(frozen=True)
class CheckStatusUpdate:
    change: CheckStatusChange | None
    resume_token: str


def application_flow_id(application_number: str) -> str:
    return f"visa-{application_number}"


class VisaApplicationController:
    def __init__(self, client: AsyncClient, flow: VisaApplicationFlow) -> None:
        self.client = client
        self.flow = flow

    async def start_application(self, application: VisaApplication) -> str:
        """Starts one run per application with the 14-day legal deadline; a repeated start starts nothing new."""
        flow_id = application_flow_id(application.application_number)
        options = StartFlowOptions(
            timeout=APPLICATION_DEADLINE,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            timeout_handler_options=FlowTimeoutHandlerOptions(
                method_timeout=timedelta(minutes=1),
                retry=RetryPolicy(
                    initial_interval=timedelta(seconds=5),
                    backoff_coefficient=2.0,
                    maximum_attempts=10,
                ),
            ),
        ).with_attribute(VISA_APPLICATION, application)
        try:
            await self.client.start_flow(self.flow, flow_id, application, options)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    async def choose_pickup_slot(self, application_number: str, slot_id: str) -> bool:
        """Returns False when the application is not waiting for a pickup slot."""
        try:
            await self.client.invoke_rpc(
                self.flow.choose_pickup_slot,
                application_flow_id(application_number),
                PickupSlotChoice(slot_id),
            )
        except RpcLockConflictError:
            return False
        except WorkerInvocationError as error:
            if error.worker_error_type == APPLICATION_NOT_AWAITING_PICKUP_SLOT_ERROR_TYPE:
                return False
            raise
        return True

    async def open_application_screen(self, application_number: str) -> ApplicationScreen:
        """What a newly opened screen shows: durable Attributes, plus the newest live check change."""
        flow_id = application_flow_id(application_number)
        values = await self.client.get_attributes(
            flow_id, APPLICATION_STATUS, CASE_NUMBER, CHECK_STATUS, PICKUP_SLOT
        )
        newest = await self.client.list_stream_messages(flow_id, CHECK_STATUS_CHANGES, 1)
        newest_change = newest.messages[0] if newest.messages else None
        return ApplicationScreen(
            status=values.get(APPLICATION_STATUS),
            case_number=values.get(CASE_NUMBER),
            check_status=values.get(CHECK_STATUS),
            pickup_slot=values.get(PICKUP_SLOT),
            resume_token=newest_change.resume_token if newest_change is not None else "",
        )

    async def read_next_check_status_change(
        self, application_number: str, resume_token: str
    ) -> CheckStatusUpdate:
        """Long-polls for the next check status change after the resume token."""
        try:
            message = await self.client.read_stream(
                application_flow_id(application_number),
                CHECK_STATUS_CHANGES,
                resume_token,
                STREAM_LONG_POLL,
            )
        except LongPollTimeoutError:
            return CheckStatusUpdate(None, resume_token)
        return CheckStatusUpdate(message.value, message.resume_token)


def new_visa_application_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"),
) -> VisaApplicationController:
    flow = VisaApplicationFlow(ConsulatePortal(), NotificationService())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/visa-applications", max_bytes=1 << 28)
    )
    registry = Registry([flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    return VisaApplicationController(client, flow)


async def run_visa_application_demo() -> None:
    """Walks one application through every user action and screen read."""
    controller = new_visa_application_controller()
    application = VisaApplication(
        application_number="A-1001",
        traveler="traveler-42",
        documents=["passport-scan.pdf", "photo.jpg"],
    )
    await controller.start_application(application)

    screen = await controller.open_application_screen(application.application_number)
    print("screen opened", screen)
    resume_token = screen.resume_token
    while screen.status is None or screen.status == IN_SECURITY_CHECK:
        update = await controller.read_next_check_status_change(
            application.application_number, resume_token
        )
        resume_token = update.resume_token
        if update.change is not None:
            print("check status changed", update.change.status)
        screen = await controller.open_application_screen(application.application_number)

    if screen.status == AWAITING_PICKUP_SLOT:
        await controller.choose_pickup_slot(
            application.application_number, "consulate-desk-2026-12-03T10:00"
        )
    print("final screen", await controller.open_application_screen(application.application_number))
