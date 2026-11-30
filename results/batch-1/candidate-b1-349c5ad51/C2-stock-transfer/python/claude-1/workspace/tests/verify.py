"""Real-server checks. Usage: python tests/verify.py HOST:PORT  (an isolated `dexcli dev`)."""
import sys, threading, uuid
from datetime import timedelta
from dex import Client, ClientOptions, Registry, Worker, WorkerOptions, open_blob_cache, BlobCacheConfig
from stock_transfer import transfer_flow as tf, transfer_ops as ops
from stock_transfer.controller import start_transfer, wait_for_transfer, get_transfer_state
from stock_transfer.warehouse_system import FakeWarehouseSystem

server = sys.argv[1]


class Flaky(FakeWarehouseSystem):
    """Times out AFTER applying the first call of each mutation, and is down for stock reads once."""
    def __init__(self):
        super().__init__(); self.seen = set(); self.reads = 0
    def get_stock(self, w, p):
        self.reads += 1
        if self.reads == 1: raise ConnectionError("down")
        return super().get_stock(w, p)
    def _apply(self, op, ref, eff):
        super()._apply(op, ref, eff)
        if ref not in self.seen:
            self.seen.add(ref); raise TimeoutError("applied but timed out")


def check(c, m): 
    print(("ok   " if c else "FAIL ") + m); 
    if not c: sys.exit(1)

fake = Flaky()
flow = tf.StockTransferFlow(fake)
cache = open_blob_cache(BlobCacheConfig("/tmp/verify-cache", 1 << 26))
reg = Registry([flow])
w = Worker(reg, cache, WorkerOptions(server_address=server))
threading.Thread(target=w.start, daemon=True).start(); w.wait_pull_registered(timeout=30)
cl = Client(reg, cache, ClientOptions(server_address=server))
import stock_transfer.controller as ctl; ctl.FLOW = flow

def T(q, n=""): return tf.Transfer(f"T-{uuid.uuid4().hex[:8]}", "P1", q, "WH-A", "WH-B", n)

t = T(10, "urgent"); start_transfer(cl, t); start_transfer(cl, t)  # idempotent start
s = wait_for_transfer(cl, t.transfer_id, 60)
check(s["status"] == "COMPLETED" and s["last_completed_stage"] == "DESTINATION_ADDED", f"completed {s['status']}")
mut = [r for r in fake.applied if t.transfer_id in r]
check(len(mut) == 4, "each of 4 stages applied exactly once despite timeouts+retries")

r = T(500); start_transfer(cl, r); s = wait_for_transfer(cl, r.transfer_id, 30)
check(s["status"] == "REFUSED" and not any(r.transfer_id in x for x in fake.applied), f"refused untouched: {s['reason']}")

# reversal logic: stage 3 (arrival note) was running when it gave up and may have applied
f2 = FakeWarehouseSystem(); x = T(5)
for st in ops.FORWARD_STAGES[:2]: ops.apply_stage(f2, x, st)
ops.apply_stage(f2, x, ops.ARRIVAL_NOTE)  # applied, then "timed out"
ops.reverse_transfer(f2, x, ops.SOURCE_REMOVED); ops.reverse_transfer(f2, x, ops.SOURCE_REMOVED)
rev = [k for k in f2.applied if k.endswith(":reverse")]
check(len(rev) == 3, f"reversal covers done + attempted stages, idempotent on repeat ({sorted(rev)})")
print(get_transfer_state(cl, t.transfer_id)); w.close()
