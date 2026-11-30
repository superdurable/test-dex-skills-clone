"""Minimal controller. Usage:
  python -m refill.controller worker
  python -m refill.controller start  <prescription_id> <phone> "<2026-12-01 09:00 Europe/Berlin>" [drug]
  python -m refill.controller refill <prescription_id>
  python -m refill.controller stop   <prescription_id>     # patient replied STOP
  python -m refill.controller status <prescription_id>
"""
import sys
import time
from datetime import datetime, timezone

from dex import (BlobCacheConfig, Client, ClientOptions, FlowAlreadyStartedError, FlowClosingError,
                 FlowNotActiveOrNotFoundError, RpcLockConflictError, StartFlowOptions, open_blob_cache)

from . import app
from . import flow as F


class Controller:
    def __init__(self) -> None:
        self.cache = open_blob_cache(BlobCacheConfig(app.CACHE_DIR + "-client", 1 << 28))
        self.client = Client(app.make_registry(), self.cache, ClientOptions(server_address=app.SERVER))

    def close(self) -> None:
        self.client.close()
        self.cache.close()

    def start(self, prescription_id: str, phone: str, first_reminder: str, drug: str = "your prescription") -> str:
        """Idempotent: a repeat for the same prescription returns the existing run."""
        opts = StartFlowOptions(request_id=f"start-{prescription_id}", ignore_already_started=True)
        return self.client.start_flow(app.FLOW, prescription_id,
                                      F.PrescriptionStart(prescription_id, phone, first_reminder, drug), opts)

    def _end(self, method, prescription_id: str) -> str:
        for i in range(8):
            try:
                return self.client.invoke_rpc(method, prescription_id, None)
            except RpcLockConflictError:
                time.sleep(0.2 * (i + 1))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                # already ended (or closing): report who ended it
                return self.status(prescription_id).get("stop_reason") or "ALREADY_ENDED"
        raise RuntimeError("busy, try again")

    def refill(self, prescription_id: str) -> str:
        return self._end(app.FLOW.record_refill, prescription_id)

    def stop(self, prescription_id: str) -> str:
        return self._end(app.FLOW.record_stop_reply, prescription_id)

    def status(self, prescription_id: str) -> dict:
        v = self.client.get_attributes(prescription_id, F.STATUS, F.STOP_REASON, F.SENT_COUNT, F.TIME_UNREADABLE,
                                       F.CHOSEN_TIME_TEXT, F.NEXT_DUE_EPOCH, F.LAST_SENT_EPOCH, F.UNCONFIRMED,
                                       F.LAST_ERROR)
        iso = lambda x: datetime.fromtimestamp(x, timezone.utc).isoformat() if x else None
        stop = v.get(F.STOP_REASON)
        return {
            "status": v.get(F.STATUS),
            "stop_reason": stop,  # REFILLED | PATIENT_STOP | None while active
            "reminders_sent": v.get(F.SENT_COUNT, 0),
            "chosen_time_unreadable": v.get(F.TIME_UNREADABLE),
            "chosen_time_text": v.get(F.CHOSEN_TIME_TEXT),
            "next_reminder_due": None if stop else iso(v.get(F.NEXT_DUE_EPOCH)),
            "last_sent": iso(v.get(F.LAST_SENT_EPOCH)),
            "unconfirmed_reminder_index": v.get(F.UNCONFIRMED),
            "last_send_error": v.get(F.LAST_ERROR),
        }


def main(argv: list[str]) -> None:
    if not argv:
        print(__doc__); return
    if argv[0] == "worker":
        app.run_worker(); return
    c = Controller()
    try:
        cmd, args = argv[0], argv[1:]
        out = getattr(c, cmd)(*args)
        print(out)
    finally:
        c.close()


if __name__ == "__main__":
    main(sys.argv[1:])
