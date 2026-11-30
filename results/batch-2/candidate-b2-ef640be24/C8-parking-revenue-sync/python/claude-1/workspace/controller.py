"""Minimal controller: starts the agreement, triggers every operator action, reads state.

Library use: SyncController(client, flow).  CLI use (Worker running separately):
    python controller.py start AGREEMENT TOTAL | status AGREEMENT | export-now AGREEMENT
    | skip-next AGREEMENT | retry AGREEMENT N | skip-failed AGREEMENT N
"""

import sys
import time
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Client, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, IdReusePolicy,
    RpcLockConflictError, StartFlowOptions, StepExecutionId, WaitForStepCompletionOptions,
)

from parking_sync.app import DEFAULT_SERVER, build_flow, open_client
from parking_sync.flow import (
    BOOKED_EXPORTS, FAILED_EXPORTS, NEXT_EXPORT, SKIPPED_EXPORTS, TOTAL_EXPORTS,
    FailedExport, FailedExportChoice, ParkingTreasurySyncFlow, SyncAgreement,
)


@dataclass(frozen=True)
class AgreementStatus:
    total_exports: int
    exports_done: int  # booked + skipped
    booked: int
    skipped: int
    next_export: int  # > total_exports once every slot has been taken
    failed_awaiting_decision: list[FailedExport]  # entries with a decision set are being acted on
    finished: bool


class AgreementNotFinishedError(Exception):
    pass


def flow_id_of(agreement_id: str) -> str:
    return f"parking-sync-{agreement_id}"


class SyncController:
    def __init__(self, client: Client, flow: ParkingTreasurySyncFlow) -> None:
        self.client = client
        self.flow = flow

    def start(self, agreement_id: str, total_exports: int) -> str:
        """Start the agreement; repeating the call for the same agreement is safe."""
        options = StartFlowOptions(
            request_id=f"start-{flow_id_of(agreement_id)}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            self.client.start_flow(self.flow, flow_id_of(agreement_id), SyncAgreement(total_exports), options)
        except FlowAlreadyStartedError as error:
            raise ValueError(f"agreement {agreement_id} already exists with other terms") from error
        # Return once the agreement is set up, so operator actions are accepted right away.
        self.client.wait_for_step_completion(
            flow_id_of(agreement_id), StepExecutionId("StartAgreement"),
            WaitForStepCompletionOptions(request_timeout=timedelta(seconds=30)),
        )
        return flow_id_of(agreement_id)

    def export_now(self, agreement_id: str) -> bool:
        return self._invoke(self.flow.request_export_now, agreement_id)

    def skip_next_export(self, agreement_id: str) -> bool:
        return self._invoke(self.flow.request_skip_next_export, agreement_id)

    def retry_failed_export(self, agreement_id: str, export_number: int) -> bool:
        return self._invoke(self.flow.retry_failed_export, agreement_id, FailedExportChoice(export_number))

    def skip_failed_export(self, agreement_id: str, export_number: int) -> bool:
        return self._invoke(self.flow.skip_failed_export, agreement_id, FailedExportChoice(export_number))

    def status(self, agreement_id: str) -> AgreementStatus:
        flow_id = flow_id_of(agreement_id)
        values = self.client.get_attributes(
            flow_id, TOTAL_EXPORTS, NEXT_EXPORT, BOOKED_EXPORTS, SKIPPED_EXPORTS, FAILED_EXPORTS
        )
        total = values.get(TOTAL_EXPORTS, 0)
        booked = values.get(BOOKED_EXPORTS, 0)
        skipped = values.get(SKIPPED_EXPORTS, 0)
        return AgreementStatus(
            total_exports=total,
            exports_done=booked + skipped,
            booked=booked,
            skipped=skipped,
            next_export=values.get(NEXT_EXPORT, 1),
            failed_awaiting_decision=list(values.get(FAILED_EXPORTS) or []),
            finished=total > 0 and booked + skipped == total,
        )

    def wait_until_finished(self, agreement_id: str, timeout: timedelta) -> None:
        self.client.wait_for_flow(flow_id_of(agreement_id), timeout)

    def _invoke(self, handler, agreement_id: str, *args) -> bool:
        """Invoke an RPC; a lock conflict with a running Step is retried briefly."""
        for attempt in range(5):
            try:
                return bool(self.client.invoke_rpc(handler, flow_id_of(agreement_id), *args))
            except RpcLockConflictError:
                time.sleep(0.2 * (attempt + 1))
            except FlowNotActiveOrNotFoundError:
                return False  # the agreement has already ended or does not exist
        raise RuntimeError("the agreement stayed busy; try again")


def main(argv: list[str]) -> None:
    flow = build_flow()
    client, cache = open_client(flow, DEFAULT_SERVER, ".dex-blob-cache-controller")
    controller = SyncController(client, flow)
    try:
        command, agreement, *rest = argv
        if command == "start":
            print(controller.start(agreement, int(rest[0])))
        elif command == "status":
            print(controller.status(agreement))
        elif command == "export-now":
            print(controller.export_now(agreement))
        elif command == "skip-next":
            print(controller.skip_next_export(agreement))
        elif command == "retry":
            print(controller.retry_failed_export(agreement, int(rest[0])))
        elif command == "skip-failed":
            print(controller.skip_failed_export(agreement, int(rest[0])))
        else:
            raise SystemExit(__doc__)
    finally:
        client.close()
        cache.close()


if __name__ == "__main__":
    main(sys.argv[1:])
