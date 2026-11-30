"""A minimal controller: register a room, change it from devices, and refresh a front-desk screen."""

from __future__ import annotations

import hashlib
import json
import os
import re
from dataclasses import dataclass, replace
from datetime import timedelta
from typing import Callable

from dex import (
    AttributeMatch,
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowConfig,
    IdReusePolicy,
    Registry,
    RequestTimeoutError,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    WaitForAttributeOptions,
    WaitForStepCompletionOptions,
    open_blob_cache,
)

from hotel_room_registry.hotel_room_flow import (
    ROOM_STATE_STORE,
    HotelRoomFlow,
    HousekeepingNotesChange,
    RateClassChange,
    RoomChangeOutcome,
    RoomRegistration,
    RoomState,
    RoomStatusChange,
)
from hotel_room_registry.key_card_service import KeyCardService
from hotel_room_registry.property_management_service import PropertyManagementSystem

REGISTER_TIMEOUT = timedelta(seconds=30)
SCREEN_WAIT_TIMEOUT = timedelta(seconds=60)


@dataclass(frozen=True)
class RegisterRoomResult:
    registered: bool
    flow_id: str = ""
    room: RoomState | None = None
    refusal: str = ""


@dataclass(frozen=True)
class ScreenRefresh:
    changed: bool
    room: RoomState | None = None


ROOM_IDENTIFIER = re.compile(r"[A-Za-z0-9]+")


def is_room_identifier(value: str) -> bool:
    """Letters and digits only, so "-" in the Flow ID and the rowKey separates exactly two parts."""
    return ROOM_IDENTIFIER.fullmatch(value) is not None


def room_flow_id(hotel_code: str, room_number: str) -> str:
    """One Flow per room; the identifiers cannot contain "-", so two rooms never share a Flow ID."""
    if not is_room_identifier(hotel_code) or not is_room_identifier(room_number):
        raise ValueError("hotel code and room number may contain only letters and digits")
    return f"room-{hotel_code}-{room_number}"


def registration_request_id(registration: RoomRegistration) -> str:
    """Hashes every registration field in a fixed order, so only identical details share a Request ID."""
    canonical = json.dumps(
        [
            registration.hotel_code,
            registration.room_number,
            registration.status,
            registration.rate_class,
            registration.housekeeping_notes,
            registration.last_cleaned_at,
        ]
    )
    return "register-room-" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


class HotelRoomController:
    def __init__(self, client: Client, flow: HotelRoomFlow) -> None:
        self.client = client
        self.flow = flow

    def register_room(self, registration: RoomRegistration) -> RegisterRoomResult:
        """Registers a room and returns once its record and registration number are saved; key cards follow later."""
        if not is_room_identifier(registration.hotel_code) or not is_room_identifier(
            registration.room_number
        ):
            return RegisterRoomResult(
                registered=False,
                refusal="hotel code and room number may contain only letters and digits",
            )
        flow_id = room_flow_id(registration.hotel_code, registration.room_number)
        options = StartFlowOptions(
            request_id=registration_request_id(registration),
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
            config_override=FlowConfig(attribute_store_names=[ROOM_STATE_STORE]),
        )
        try:
            self.client.start_flow(self.flow, flow_id, registration, options)
        except FlowAlreadyStartedError:
            return RegisterRoomResult(
                registered=False,
                refusal="this room is already registered with different details",
            )
        # A repeated identical registration attaches to the existing run and waits for the same Step.
        self.client.wait_for_step_completion(
            flow_id,
            StepExecutionId("SaveRoomRecord"),
            WaitForStepCompletionOptions(request_timeout=REGISTER_TIMEOUT),
        )
        room = self.client.invoke_rpc(self.flow.describe_room, flow_id)
        return RegisterRoomResult(registered=True, flow_id=flow_id, room=room)

    def change_room_status(
        self, hotel_code: str, room_number: str, change: RoomStatusChange
    ) -> RoomChangeOutcome:
        flow_id = room_flow_id(hotel_code, room_number)
        return self._apply_room_change(
            lambda: self.client.invoke_rpc(self.flow.update_room_status, flow_id, change)
        )

    def change_housekeeping_notes(
        self, hotel_code: str, room_number: str, change: HousekeepingNotesChange
    ) -> RoomChangeOutcome:
        flow_id = room_flow_id(hotel_code, room_number)
        return self._apply_room_change(
            lambda: self.client.invoke_rpc(self.flow.update_housekeeping_notes, flow_id, change)
        )

    def change_rate_class(
        self, hotel_code: str, room_number: str, change: RateClassChange
    ) -> RoomChangeOutcome:
        flow_id = room_flow_id(hotel_code, room_number)
        return self._apply_room_change(
            lambda: self.client.invoke_rpc(self.flow.update_rate_class, flow_id, change)
        )

    def watch_room(self, hotel_code: str, room_number: str, last_seen_revision: int) -> ScreenRefresh:
        """Waits until the room changes after the revision the screen shows, then reads the room."""
        flow_id = room_flow_id(hotel_code, room_number)
        try:
            self.client.wait_for_attribute_match(
                flow_id,
                self.flow.revision,
                AttributeMatch.greater_than(last_seen_revision),
                WaitForAttributeOptions(request_timeout=SCREEN_WAIT_TIMEOUT),
            )
        except RequestTimeoutError:
            return ScreenRefresh(changed=False)
        room = self.client.invoke_rpc(self.flow.describe_room, flow_id)
        return ScreenRefresh(changed=True, room=room)

    def read_room(self, hotel_code: str, room_number: str) -> RoomState:
        return self.client.invoke_rpc(self.flow.describe_room, room_flow_id(hotel_code, room_number))

    @staticmethod
    def _apply_room_change(invoke: Callable[[], RoomChangeOutcome]) -> RoomChangeOutcome:
        try:
            return invoke()
        except RpcLockConflictError:
            return RoomChangeOutcome(
                applied=False,
                reason="someone else is changing this room right now; try again",
            )


def new_hotel_room_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> HotelRoomController:
    flow = HotelRoomFlow(PropertyManagementSystem(), KeyCardService())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/hotel-room", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return HotelRoomController(client, flow)


def run_front_desk_scenario(controller: HotelRoomController) -> None:
    """Exercises every user action once against a running Dex Server and Worker."""
    registration = RoomRegistration(
        hotel_code="LIS01",
        room_number="412",
        status="cleanAndVacant",
        rate_class="deluxe-king",
        housekeeping_notes="extra pillows on request",
        last_cleaned_at="2026-11-24T09:30:00Z",
    )
    registered = controller.register_room(registration)
    print("register:", registered)
    print("register again, same details:", controller.register_room(registration))
    print(
        "register again, other details:",
        controller.register_room(replace(registration, rate_class="standard")),
    )
    if not registered.registered or registered.room is None:
        return

    seen = registered.room.revision
    print("front desk:", controller.change_room_status("LIS01", "412", RoomStatusChange("occupied")))
    print(
        "housekeeper:",
        controller.change_housekeeping_notes(
            "LIS01", "412", HousekeepingNotesChange("guest asked for late check-out")
        ),
    )
    print("revenue manager:", controller.change_rate_class("LIS01", "412", RateClassChange("deluxe-king-flex")))
    print(
        "housekeeper:",
        controller.change_room_status(
            "LIS01", "412", RoomStatusChange("cleanAndVacant", cleaned_at="2026-11-25T11:05:00Z")
        ),
    )
    print("screen refresh:", controller.watch_room("LIS01", "412", seen))
    print("room now:", controller.read_room("LIS01", "412"))
