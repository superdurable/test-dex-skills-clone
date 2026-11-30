import argparse
import random
import threading
import time
import uuid

from dex import (BlobCacheConfig, Client, ClientOptions, FlowNotActiveOrNotFoundError,
                 IdReusePolicy, PullWorkerOptions, Registry, RPCInvokeOptions,
                 RpcLockConflictError, StartFlowOptions, Worker, WorkerOptions,
                 open_blob_cache)
from auction import (ACTIVITY, BIDS, DEADLINE, ENDING, NOTE, SEQUENCE, STATUS, WINDOW,
                     Auction, BidInput, BidResult, CloseInput, CloseResult, PageInput, now)


def notify_bidder(bidder: str, reason: str) -> bool:
    """Fixed stand-in for a notification service; no network calls."""
    return True


class AuctionController:
    def __init__(self, server: str = '127.0.0.1:8801') -> None:
        self.flow = Auction()
        self.registry = Registry([self.flow])
        self.cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=server))
        self.worker = Worker(self.registry, self.cache, WorkerOptions(
            server_address=server, pull=PullWorkerOptions(max_concurrent_tasks=64),
            flow_definition_paths=('definitions/auction.json',)))
        self.thread = threading.Thread(target=self.worker.start, daemon=True)
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)

    def shutdown(self) -> None:
        self.worker.close()
        self.thread.join()
        self.client.close()
        self.cache.close()

    def start(self, auction_id: str, request_id: str) -> str:
        options = StartFlowOptions(request_id=request_id, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW)
        for attribute, value in ((STATUS, 'open'), (ENDING, ''), (NOTE, ''),
                                 (DEADLINE, now() + WINDOW), (SEQUENCE, 0), (BIDS, [])):
            options = options.with_attribute(attribute, value)
        return self.client.start_flow(self.flow, auction_id, WINDOW, options)

    def _invoke(self, method, auction_id, input, request_id):
        delay = 0.002
        while True:
            try:
                return self.client.invoke_rpc(method, auction_id, input,
                    options=RPCInvokeOptions(request_id=request_id))
            except RpcLockConflictError:
                time.sleep(random.uniform(delay / 2, delay))
                delay = min(delay * 2, 0.25)

    def bid(self, auction_id: str, bidder: str, amount_cents: int, request_id: str) -> BidResult:
        if not isinstance(bidder, str) or not bidder.strip():
            result = BidResult(False, 'A bidder is required.', 0)
        elif type(amount_cents) is not int or amount_cents <= 0:
            result = BidResult(False, 'The amount must be positive US cents.', 0)
        else:
            try:
                result = self._invoke(self.flow.place_bid, auction_id, BidInput(bidder, amount_cents), request_id)
            except FlowNotActiveOrNotFoundError:
                result = BidResult(False, 'The auction is not open or does not exist.', 0)
        if not result.accepted:
            notify_bidder(bidder, result.reason)
        return result

    def close(self, auction_id: str, note: str, request_id: str) -> CloseResult:
        try:
            return self._invoke(self.flow.close_auction, auction_id, CloseInput(note), request_id)
        except FlowNotActiveOrNotFoundError:
            return CloseResult(False, 'The auction is not open or does not exist.')

    def read(self, auction_id: str, before_sequence: int = 0):
        return self.client.invoke_rpc(self.flow.get_auction, auction_id, PageInput(before_sequence))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['demo', 'worker'])
    parser.add_argument('--server', default='127.0.0.1:8801')
    args = parser.parse_args()
    controller = AuctionController(args.server)
    try:
        if args.command == 'worker':
            threading.Event().wait()
        else:
            auction_id = 'auction-' + uuid.uuid4().hex
            print('auction:', auction_id, 'run:', controller.start(auction_id, uuid.uuid4().hex))
            print('bid:', controller.bid(auction_id, 'Ada', 2500, uuid.uuid4().hex))
            print('close:', controller.close(auction_id, 'Thank you', uuid.uuid4().hex))
            print('state:', controller.read(auction_id))
    finally:
        controller.shutdown()

if __name__ == '__main__':
    main()
