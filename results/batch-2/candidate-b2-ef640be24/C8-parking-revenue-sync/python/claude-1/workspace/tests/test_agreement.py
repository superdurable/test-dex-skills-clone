"""End-to-end tests against a real local server:  dexcli dev --dex-port 8811 --web-port 8812 --open=false
Timers keep their real six hours; the tests skip them through the Client."""

import threading
import time
from datetime import timedelta
from uuid import uuid4

import pytest
from dex import (
    AttributeMatch, DexServiceError, FlowStatus, Registry, StepExecutionId, TimerId,
    Worker, WorkerOptions, WaitForAttributeOptions, open_blob_cache, BlobCacheConfig,
    Client, ClientOptions,
)

from controller import SyncController, flow_id_of
from parking_sync.app import build_flow
from parking_sync.flow import BOOKED_EXPORTS, NEXT_EXPORT, SKIPPED_EXPORTS, export_reference
from parking_sync.services import LedgerRejectedError, ParkingMeterService, TreasuryLedger

SERVER = "127.0.0.1:8811"
WAIT = timedelta(seconds=30)


class RecordingLedger(TreasuryLedger):
    """Dedups by reference like the real ledger and can be told to reject exports."""

    def __init__(self) -> None:
        self.booked: dict[str, int] = {}
        self.calls: list[str] = []
        self.rejecting: set[str] = set()

    def book(self, reference: str, amount_cents: int) -> None:
        self.calls.append(reference)
        if reference in self.rejecting:
            raise LedgerRejectedError(f"ledger closed for {reference}")
        self.booked[reference] = amount_cents


@pytest.fixture(scope="module")
def ledger() -> RecordingLedger:
    return RecordingLedger()


@pytest.fixture(scope="module")
def controller(ledger, tmp_path_factory):
    flow = build_flow(ParkingMeterService(), ledger)
    cache = open_blob_cache(BlobCacheConfig(str(tmp_path_factory.mktemp("cache")), 1 << 28))
    registry = Registry([flow])
    client = Client(registry, cache, ClientOptions(server_address=SERVER))
    if not client.health_check():
        pytest.skip("start dexcli dev --dex-port 8811 --web-port 8812 --open=false first")
    worker = Worker(registry, cache, WorkerOptions(server_address=SERVER))
    thread = threading.Thread(target=worker.start, daemon=True)
    thread.start()
    worker.wait_pull_registered(timeout=30)
    yield SyncController(client, flow)
    worker.close()
    thread.join(timeout=30)
    client.close()
    cache.close()


def new_agreement() -> str:
    return f"t-{uuid4().hex[:12]}"


def wait_attribute(controller, agreement, attribute, at_least: int) -> None:
    controller.client.wait_for_attribute_match(
        flow_id_of(agreement), attribute, AttributeMatch.greater_than_or_equal(at_least),
        WaitForAttributeOptions(request_timeout=WAIT),
    )


def fire_timer(controller, agreement: str, export_number: int) -> None:
    """Skip the six-hour Timer of one export slot (retrying until that slot is waiting)."""
    deadline = time.monotonic() + 30
    while True:
        try:
            controller.client.skip_timer(
                flow_id_of(agreement), StepExecutionId("AwaitExportSlot", export_number),
                TimerId(condition_index=0),
            )
            return
        except DexServiceError:
            if time.monotonic() > deadline:
                raise
            time.sleep(0.2)


def finish(controller, agreement: str):
    result = controller.client.wait_for_flow(flow_id_of(agreement), WAIT)
    assert result.status is FlowStatus.COMPLETED
    return controller.status(agreement)


def test_every_export_books_once_and_the_agreement_ends(controller, ledger):
    agreement = new_agreement()
    controller.start(agreement, 3)
    controller.start(agreement, 3)  # a repeated start is the same start
    for number in (1, 2, 3):
        fire_timer(controller, agreement, number)
    status = finish(controller, agreement)
    assert (status.exports_done, status.booked, status.skipped) == (3, 3, 0)
    refs = [export_reference(flow_id_of(agreement), n) for n in (1, 2, 3)]
    assert [r for r in ledger.calls if r in refs] == refs
    assert all(ledger.booked[r] == 125_000 for r in refs)


def test_export_now_and_skip_count_as_exports_and_restart_the_rhythm(controller, ledger):
    agreement = new_agreement()
    controller.start(agreement, 3)
    assert controller.skip_next_export(agreement)
    wait_attribute(controller, agreement, SKIPPED_EXPORTS, 1)
    assert controller.export_now(agreement)
    wait_attribute(controller, agreement, BOOKED_EXPORTS, 1)
    wait_attribute(controller, agreement, NEXT_EXPORT, 3)
    fire_timer(controller, agreement, 3)
    status = finish(controller, agreement)
    assert (status.exports_done, status.booked, status.skipped) == (3, 2, 1)
    assert export_reference(flow_id_of(agreement), 1) not in ledger.calls  # skipped: nothing booked
    assert export_reference(flow_id_of(agreement), 2) in ledger.booked


def test_failed_exports_are_decided_separately_and_do_not_block_later_ones(controller, ledger):
    agreement = new_agreement()
    flow_id = flow_id_of(agreement)
    ledger.rejecting |= {export_reference(flow_id, 1), export_reference(flow_id, 2)}
    controller.start(agreement, 3)
    for number in (1, 2, 3):
        fire_timer(controller, agreement, number)
    wait_attribute(controller, agreement, BOOKED_EXPORTS, 1)  # export 3 went on as usual

    deadline = time.monotonic() + 30
    while len(controller.status(agreement).failed_awaiting_decision) < 2:
        assert time.monotonic() < deadline
        time.sleep(0.2)
    status = controller.status(agreement)
    assert sorted(f.export_number for f in status.failed_awaiting_decision) == [1, 2]
    assert all("rejected" in f.reason or "ledger closed" in f.reason for f in status.failed_awaiting_decision)
    assert ledger.calls.count(export_reference(flow_id, 1)) == 3  # three tries, then escalated
    assert not status.finished

    ledger.rejecting.clear()  # the operator fixed the problem
    assert controller.retry_failed_export(agreement, 1)
    assert not controller.retry_failed_export(agreement, 1)  # one decision per failed export
    assert controller.skip_failed_export(agreement, 2)
    status = finish(controller, agreement)
    assert (status.booked, status.skipped, status.failed_awaiting_decision) == (2, 1, [])
    assert export_reference(flow_id, 1) in ledger.booked
    assert export_reference(flow_id, 2) not in ledger.booked
