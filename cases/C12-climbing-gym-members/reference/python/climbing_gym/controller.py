"""A minimal controller: open and close a gym, manage members, record and page check-ins."""

from __future__ import annotations

import os
import time
from typing import Callable, TypeVar

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    StopFlowOptions,
    StopType,
    open_blob_cache,
)

from climbing_gym.climbing_gym_flow import (
    CURRENT_CHECK_IN_CHUNK,
    CheckIn,
    CheckInChunk,
    CheckInInput,
    CheckInLogState,
    CheckInPage,
    CheckInPageRequest,
    ClimbingGymFlow,
    GymMember,
    GymMemberChange,
    card_partition,
    validate_check_in_page_token,
)

LOCK_CONFLICT_ATTEMPTS = 3
LOCK_CONFLICT_BACKOFF_SECONDS = 0.2

T = TypeVar("T")


class TryAgainError(Exception):
    pass


def gym_flow_id(gym_id: str) -> str:
    return f"gym-{gym_id}"


class ClimbingGymController:
    def __init__(self, client: Client, flow: ClimbingGymFlow) -> None:
        self.client = client
        self.flow = flow

    def open_gym(self, gym_id: str) -> str:
        """Opens the gym's directory and log when it joins the chain; the run has no Flow timeout."""
        flow_id = gym_flow_id(gym_id)
        options = (
            # A retried open of the same gym returns the run it started.
            StartFlowOptions(ignore_already_started=True, request_id=f"open-gym-{gym_id}")
            .with_attribute(self.flow.check_in_log_state, CheckInLogState(next_sequence=1))
            .with_attribute(self.flow.check_in_chunks, CURRENT_CHECK_IN_CHUNK, CheckInChunk())
        )
        self.client.start_flow(self.flow, flow_id, None, options)
        return flow_id

    def close_gym(self, gym_id: str) -> None:
        """Closes the gym's directory and log as one unit when it leaves the chain."""
        self.client.stop_flow(gym_flow_id(gym_id), StopFlowOptions(type=StopType.GRACEFUL_COMPLETE))

    def register_member(self, gym_id: str, member: GymMember) -> GymMember:
        """Registers a member, or replaces the record; locks only the card's partition."""
        _, partition_name = card_partition(member.card_number)
        members = self.flow.members_by_card_partition
        return retry_on_lock_conflict(
            lambda: self.client.invoke_rpc(
                self.flow.upsert_member,
                gym_flow_id(gym_id),
                member,
                options=RPCInvokeOptions(
                    lock_attribute_map_instances=(members.lock(partition_name),),
                    load_attribute_map_instances=(members.load(partition_name),),
                ),
            )
        )

    def update_member(self, gym_id: str, change: GymMemberChange) -> GymMember:
        """Changes some fields of one member; locks only the card's partition."""
        _, partition_name = card_partition(change.card_number)
        members = self.flow.members_by_card_partition
        return retry_on_lock_conflict(
            lambda: self.client.invoke_rpc(
                self.flow.update_member,
                gym_flow_id(gym_id),
                change,
                options=RPCInvokeOptions(
                    lock_attribute_map_instances=(members.lock(partition_name),),
                    load_attribute_map_instances=(members.load(partition_name),),
                ),
            )
        )

    def find_member(self, gym_id: str, card_number: str) -> GymMember:
        """Looks a member up by card number, loading only that card's partition."""
        _, partition_name = card_partition(card_number)
        return self.client.invoke_rpc(
            self.flow.get_member_by_card,
            gym_flow_id(gym_id),
            card_number,
            options=RPCInvokeOptions(
                load_attribute_map_instances=(
                    self.flow.members_by_card_partition.load(partition_name),
                )
            ),
        )

    def check_in(self, gym_id: str, card_number: str, checked_in_at_millis: int) -> CheckIn:
        """Adds one check-in with the time the front desk recorded."""
        return retry_on_lock_conflict(
            lambda: self.client.invoke_rpc(
                self.flow.record_check_in,
                gym_flow_id(gym_id),
                CheckInInput(card_number, checked_in_at_millis),
            )
        )

    def read_check_in_page(self, gym_id: str, page_token: str) -> CheckInPage:
        """Reads one page of the log, newest first; pass "" for the newest page."""
        token = validate_check_in_page_token(page_token)
        return self.client.invoke_rpc(
            self.flow.get_check_in_page,
            gym_flow_id(gym_id),
            CheckInPageRequest(token),
            options=RPCInvokeOptions(
                load_attribute_map_instances=(self.flow.check_in_chunks.load(token),)
            ),
        )


def retry_on_lock_conflict(invoke: Callable[[], T]) -> T:
    """Retries an idempotent write a few times; then the desk is told to try again."""
    attempt = 1
    while True:
        try:
            return invoke()
        except RpcLockConflictError as error:
            if attempt >= LOCK_CONFLICT_ATTEMPTS:
                raise TryAgainError("another desk is changing this record; try again") from error
            time.sleep(LOCK_CONFLICT_BACKOFF_SECONDS * attempt)
            attempt += 1


def new_climbing_gym_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> ClimbingGymController:
    flow = ClimbingGymFlow()
    cache = open_blob_cache(BlobCacheConfig(directory=".dex-blob-cache/climbing-gym", max_bytes=1 << 28))
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return ClimbingGymController(client, flow)


def run_climbing_gym_demo(controller: ClimbingGymController) -> None:
    """Walks through every desk action once against a running Dex server."""
    gym_id = "boulder-north"
    controller.open_gym(gym_id)
    controller.register_member(
        gym_id,
        GymMember(" abc-12345", "Mira Hollis", "monthly", "2026-03-14", belay_certified=False),
    )
    controller.update_member(gym_id, GymMemberChange("ABC-12345", belay_certified=True))
    print(controller.find_member(gym_id, "Abc-12345 "))
    controller.check_in(gym_id, "abc-12345", 1_790_000_000_000)
    newest = controller.read_check_in_page(gym_id, "")
    print(newest.check_ins)
    if newest.older_page_token:
        print(controller.read_check_in_page(gym_id, newest.older_page_token))
    controller.close_gym(gym_id)
