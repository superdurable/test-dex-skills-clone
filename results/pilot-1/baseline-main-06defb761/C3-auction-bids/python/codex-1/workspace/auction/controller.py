import random
import threading
import time
from dataclasses import dataclass
from datetime import timedelta

from dex import (BlobCacheConfig, Client, ClientOptions, FlowClosingError,
                 FlowNotActiveOrNotFoundError, FlowConfig, IdReusePolicy,
                 PullWorkerOptions, Registry, RpcLockConflictError, StartFlowOptions,
                 Worker, WorkerOptions, open_blob_cache)
from .process import Auction, AuctionState, Bid, BidResult, STATE

@dataclass(frozen=True)
class Page:
    bids: list[Bid]
    next_before: int | None

class AuctionController:
    def __init__(self, server_address: str = '127.0.0.1:8801', cache_dir: str = '.auction-cache'):
        self.flow = Auction()
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.registry = Registry([self.flow])
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=server_address))
        self.worker = Worker(self.registry, self.cache, WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=32)))
        self.thread = threading.Thread(target=self.worker.start, daemon=True)

    def __enter__(self):
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)
        return self

    def __exit__(self, *args):
        self.worker.close()
        self.thread.join()
        self.client.close()
        self.cache.close()

    def start(self, auction_id: str, request_id: str) -> str:
        options = StartFlowOptions(request_id=request_id, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW,
                                   config_override=FlowConfig(history_window_events=1000, delete_expired_history_objects=True))
        return self.client.start_flow(self.flow, auction_id, None, options.with_attribute(STATE, AuctionState()))

    def _mutate(self, method, auction_id, value):
        delay = 0.001
        while True:
            try:
                return self.client.invoke_rpc(method, auction_id, value)
            except RpcLockConflictError:
                time.sleep(random.uniform(delay / 2, delay))
                delay = min(delay * 2, 0.1)
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                state = self.state(auction_id)
                if state.status == 'ended':
                    return None
                raise

    def bid(self, auction_id: str, bidder: str, amount_cents: int) -> BidResult:
        if not isinstance(bidder, str) or not bidder.strip():
            return BidResult(False, 'Bidder is required')
        if type(amount_cents) is not int or amount_cents <= 0:
            return BidResult(False, 'Amount must be positive whole cents')
        result = self._mutate(self.flow.place_bid, auction_id, Bid(bidder, amount_cents))
        return result if result is not None else BidResult(False, 'Auction has ended')

    def close(self, auction_id: str, note: str) -> bool:
        return bool(self._mutate(self.flow.close_auction, auction_id, note))

    def state(self, auction_id: str) -> AuctionState:
        state = self.client.get_attributes(auction_id, STATE).get(STATE)
        if state is None:
            raise RuntimeError('Auction state is missing')
        return state

    def bids(self, auction_id: str, before: int | None = None) -> Page:
        if before is not None and (type(before) is not int or before < 1):
            raise ValueError('before must be a positive sequence number')
        state = self.state(auction_id)
        bids = [b for b in reversed(state.bids) if before is None or b.sequence < before]
        selected = bids[:50]
        return Page(selected, selected[-1].sequence if len(bids) > 50 else None)
