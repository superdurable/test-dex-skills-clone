"""Minimal programmatic controller. Run the worker with `python controller.py`."""
import hashlib
import os
import threading

from dex import (BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry,
                 RPCInvokeOptions, StartFlowOptions, Worker, WorkerOptions,
                 open_blob_cache)
from auction import AuctionFlow, AuctionState, Bid, CHUNKS, PAGE_SIZE, RETENTION, STATE, chunk_key

FLOW = AuctionFlow()

class AuctionController:
    def __init__(self, address: str = "127.0.0.1:8801"):
        self.cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 30))
        self.registry = Registry([FLOW])
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=address))
        self.worker = Worker(self.registry, self.cache, WorkerOptions(server_address=address))
        self.thread = threading.Thread(target=self.worker.start, daemon=True)
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)

    def start(self, auction_id: str) -> str:
        request_id = hashlib.sha256(auction_id.encode()).hexdigest()
        return self.client.start_flow(FLOW, auction_id, None,
            StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, request_id=request_id, ignore_already_started=True))

    def bid(self, auction_id: str, bidder: str, amount_cents: int, request_id: str):
        return self.client.invoke_rpc(FLOW.place_bid, auction_id, Bid(bidder, amount_cents),
                                      options=RPCInvokeOptions(request_id=request_id))

    def close_auction(self, auction_id: str, note: str, request_id: str):
        return self.client.invoke_rpc(FLOW.end_auction, auction_id, note,
                                      options=RPCInvokeOptions(request_id=request_id))

    def state(self, auction_id: str):
        return self.client.get_attributes(auction_id, STATE).get(STATE) or AuctionState()

    def bids(self, auction_id: str, before: int | None = None):
        state = self.state(auction_id)
        if state is None:
            return [], None
        newest = min((before - 1) if before is not None else state.next_sequence - 1,
                     state.next_sequence - 1)
        oldest = max(1, state.next_sequence - RETENTION)
        if newest < oldest:
            return [], None
        lower = max(oldest, newest - PAGE_SIZE + 1)
        keys = list(dict.fromkeys(chunk_key(i) for i in range(lower, newest + 1)))
        values = self.client.get_attributes(auction_id, *(CHUNKS.instance(k) for k in keys))
        found = []
        for key in keys:
            chunk = values.get(CHUNKS.instance(key))
            if chunk:
                found.extend(b for b in chunk.bids if lower <= b.sequence <= newest)
        found.sort(key=lambda b: b.sequence, reverse=True)
        return found, (lower if lower > oldest else None)

    def shutdown(self):
        self.worker.close()
        self.thread.join()
        self.client.close()
        self.cache.close()

if __name__ == "__main__":
    controller = AuctionController(os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    print("Worker ready; import AuctionController to submit actions.", flush=True)
    try:
        threading.Event().wait()
    except KeyboardInterrupt:
        controller.shutdown()
