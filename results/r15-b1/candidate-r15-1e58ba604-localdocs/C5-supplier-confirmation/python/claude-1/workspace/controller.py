"""Minimal controller: start a PO, trigger every user action, read its state.

CLI:  DEX_SERVER_ADDRESS=host:port python controller.py <command> PO [note]
  start PO | confirm PO [note] | decline PO [note] | cancel PO [note]
  state PO | outcome PO | expire PO   (expire skips the 48h timer; for testing)
"""
import json
import os
import sys

from dex import (
    BlobCacheConfig, Client, ClientOptions, FlowClosingError, FlowNotActiveOrNotFoundError,
    StartFlowOptions, StepExecutionId, TimerId, open_blob_cache,
)

from po_app.purchase_order_flow import (
    AWAITING, DEADLINE_TIMER_ID, FULFILMENT_NUMBER, NOTE, REASON, STATUS, Answer,
)
from po_app.registry import PURCHASE_ORDER_FLOW, make_registry


class PurchaseOrderController:
    def __init__(self, server_address: str | None = None) -> None:
        addr = server_address or os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")
        self._cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache"), 1 << 28))
        self._client = Client(make_registry(), self._cache, ClientOptions(server_address=addr))

    def close(self) -> None:
        self._client.close()
        self._cache.close()

    # --- actions -------------------------------------------------------
    def start(self, po: str) -> str:
        """Place a PO: starts its Flow (idempotent per PO number)."""
        return self._client.start_flow(
            PURCHASE_ORDER_FLOW, po, po,
            StartFlowOptions(request_id=f"start-{po}", ignore_already_started=True)
            .with_attribute(STATUS, AWAITING),
        )

    def _answer(self, rpc, po: str, note: str, by: str) -> dict:
        try:
            result = self._client.invoke_rpc(rpc, po, Answer(note, by))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            result = "too_late"
        state = self.state(po)
        if result == "accepted" and state["status"] != AWAITING:
            result = "accepted"  # stored; the state shows what decided
        elif result.startswith("too_late") or result == "too_late":
            result = "too_late"
        return {"result": result, **state}

    def confirm(self, po: str, note: str = "") -> dict:
        return self._answer(PURCHASE_ORDER_FLOW.confirm_purchase_order, po, note, "supplier")

    def decline(self, po: str, note: str = "") -> dict:
        return self._answer(PURCHASE_ORDER_FLOW.decline_purchase_order, po, note, "supplier")

    def cancel(self, po: str, note: str = "") -> dict:
        return self._answer(PURCHASE_ORDER_FLOW.cancel_purchase_order, po, note, "buyer")

    def expire(self, po: str) -> None:
        """Test aid: fire the 48 hour deadline now."""
        self._client.skip_timer(po, StepExecutionId("AwaitSupplierAnswer"), TimerId(condition_id=DEADLINE_TIMER_ID))

    # --- reads ---------------------------------------------------------
    def state(self, po: str) -> dict:
        v = self._client.get_attributes(po, STATUS, NOTE, REASON, FULFILMENT_NUMBER)
        return {
            "purchase_order_number": po,
            "status": v.get(STATUS, AWAITING),
            "note": v.get(NOTE, ""),
            "reason": v.get(REASON, ""),
            "fulfilment_number": v.get(FULFILMENT_NUMBER, ""),
        }

    def outcome(self, po: str) -> str | None:
        """confirmed | declined | cancelled, or None while still waiting."""
        s = self.state(po)["status"]
        return None if s == AWAITING else s


def main(argv: list[str]) -> None:
    cmd, po, note = argv[1], argv[2], (argv[3] if len(argv) > 3 else "")
    c = PurchaseOrderController()
    try:
        out = {
            "start": lambda: {"run_id": c.start(po)},
            "confirm": lambda: c.confirm(po, note),
            "decline": lambda: c.decline(po, note),
            "cancel": lambda: c.cancel(po, note),
            "expire": lambda: (c.expire(po), {"ok": True})[1],
            "state": lambda: c.state(po),
            "outcome": lambda: {"outcome": c.outcome(po)},
        }[cmd]()
        print(json.dumps(out))
    finally:
        c.close()


if __name__ == "__main__":
    main(sys.argv)
