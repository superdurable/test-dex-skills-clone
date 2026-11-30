"""Minimal controller: start a digitization, stop it, read its state."""

from datetime import timedelta

from dex import (
    Client,
    FlowAlreadyStartedError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    StartFlowOptions,
)

from archive.flow import (
    BOX_COUNT,
    KINDS,
    DigitizationFlow,
    DigitizationRequest,
    DigitizationStatus,
    StopRequest,
)


def flow_id_for(collection_id: str) -> str:
    return f"digitization-{collection_id}"


class DigitizationController:
    def __init__(self, client: Client, flow: DigitizationFlow) -> None:
        self.client = client
        self.flow = flow

    def start_digitization(self, collection_id: str, box_count: int) -> str:
        """Idempotent: starting the same collection again attaches to the same run."""
        request = DigitizationRequest(collection_id, box_count)
        options = StartFlowOptions(
            request_id=f"start-{collection_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            return self.client.start_flow(
                self.flow, flow_id_for(collection_id), request, options
            )
        except FlowAlreadyStartedError as error:
            raise ValueError(f"collection {collection_id} was already digitized") from error

    def stop_digitization(self, collection_id: str, kinds: tuple[str, ...] = ()) -> None:
        """Stop all kinds, or only the named ones; each finishes its current box."""
        self.client.invoke_rpc(
            self.flow.stop_digitization, flow_id_for(collection_id), StopRequest(kinds)
        )

    def get_status(self, collection_id: str) -> dict[str, DigitizationStatus] | None:
        reads = [BOX_COUNT]
        for kind in KINDS:
            ks = DigitizationFlow.kinds[kind]
            reads += [ks.boxes_done, ks.state]
        try:
            values = self.client.get_attributes(flow_id_for(collection_id), *reads)
        except FlowNotFoundError:
            return None
        total = values.get(BOX_COUNT, 0)
        result = {}
        for kind in KINDS:
            ks = DigitizationFlow.kinds[kind]
            state = values.get(ks.state, "") or "RUNNING"
            result[kind] = DigitizationStatus(
                kind, values.get(ks.boxes_done, 0), total, state, state == "STOPPED"
            )
        return result

    def wait_until_finished(self, collection_id: str, timeout: timedelta) -> FlowStatus:
        """Block until the digitization ended; LongPollTimeoutError means still running."""
        return self.client.wait_for_flow(flow_id_for(collection_id), timeout).status
