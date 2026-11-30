"""Minimal controller: start a transfer, read its state."""

from dataclasses import dataclass

from dex import AsyncClient, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, StartFlowOptions

from transfers.flow import (
    IN_PROGRESS,
    STAGES,
    STAGES_DONE,
    TRANSFER_DETAIL,
    TRANSFER_STATUS,
    TransferRequest,
    WarehouseTransferFlow,
)


class TransferConflictError(Exception):
    """The transfer ID is already used by a different transfer."""


@dataclass(frozen=True)
class TransferState:
    transfer_id: str
    status: str  # in_progress | completed | refused | failed
    detail: str
    stages_done: tuple[str, ...]


class TransferController:
    def __init__(self, client: AsyncClient, flow: WarehouseTransferFlow) -> None:
        self._client = client
        self._flow = flow

    @staticmethod
    def flow_id(transfer_id: str) -> str:
        return f"transfer-{transfer_id}"

    async def start_transfer(self, request: TransferRequest) -> str:
        """User action: request a transfer. Safe to repeat with the same transfer_id."""
        options = StartFlowOptions(
            request_id=f"start-{request.transfer_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        ).with_attribute(TRANSFER_STATUS, IN_PROGRESS)
        try:
            await self._client.start_flow(
                self._flow, self.flow_id(request.transfer_id), request, options
            )
        except FlowAlreadyStartedError as error:
            raise TransferConflictError(request.transfer_id) from error
        return request.transfer_id

    async def get_transfer_state(self, transfer_id: str) -> TransferState | None:
        """Staff view: current state, available at any time. None if unknown."""
        try:
            values = await self._client.get_attributes(
                self.flow_id(transfer_id), TRANSFER_STATUS, TRANSFER_DETAIL, STAGES_DONE
            )
        except FlowNotFoundError:
            return None
        done = values.get(STAGES_DONE, 0)
        return TransferState(
            transfer_id=transfer_id,
            status=values.get(TRANSFER_STATUS, IN_PROGRESS),
            detail=values.get(TRANSFER_DETAIL, ""),
            stages_done=STAGES[:done],
        )
