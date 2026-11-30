"""Minimal in-process controller. Amounts are integer US cents."""
from threading import Thread
from dex import (BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry,
                 StartFlowOptions, Worker, WorkerOptions, open_blob_cache)
from auction import AuctionFlow, AuctionState, Bid, CHUNKS, MAX_PAGES, PAGE_SIZE, STATE

class AuctionController:
    def __init__(self, address: str = '127.0.0.1:8801') -> None:
        self.flow = AuctionFlow()
        self.registry = Registry([self.flow])
        self.cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
        self.worker = Worker(self.registry, self.cache, WorkerOptions(server_address=address))
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=address))
        self.thread = Thread(target=self.worker.start, daemon=True)
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)

    def start(self, auction_id: str) -> str:
        return self.client.start_flow(self.flow, auction_id, None, StartFlowOptions(
            request_id=f'auction:{auction_id}', ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW))

    def bid(self, auction_id: str, bidder: str, amount_cents: int):
        return self.client.invoke_rpc(self.flow.place_bid, auction_id, Bid(bidder, amount_cents))

    def end(self, auction_id: str, note: str):
        return self.client.invoke_rpc(self.flow.end_auction, auction_id, note)

    def state(self, auction_id: str) -> AuctionState:
        return self.client.get_attributes(auction_id, STATE).get(STATE) or AuctionState()

    def bids(self, auction_id: str, page_token: str = ''):
        state = self.state(auction_id)
        completed = (state.next_sequence - 1) // PAGE_SIZE
        if page_token == '':
            key = 'current' if (state.next_sequence - 1) % PAGE_SIZE else str(completed - 1)
        else:
            if not page_token.isascii() or not page_token.isdigit():
                raise ValueError('invalid page token')
            key = str(int(page_token))
        oldest = max(0, completed - MAX_PAGES + (1 if (state.next_sequence - 1) % PAGE_SIZE else 0))
        if key != 'current' and (int(key) < oldest or int(key) >= completed):
            if state.next_sequence == 1 and not page_token:
                return [], ''
            raise ValueError('page expired or not found')
        instance = CHUNKS.instance(key)
        chunk = self.client.get_attributes(auction_id, instance).get(instance)
        if chunk is None:
            raise ValueError('page expired or not found')
        previous = completed - 1 if key == 'current' else int(key) - 1
        return list(reversed(chunk.bids)), str(previous) if previous >= oldest else ''

    def close(self) -> None:
        self.worker.close()
        self.thread.join()
        self.client.close()
        self.cache.close()
