"""Minimal start and read controller; runs a Worker in this process."""
import argparse
import threading
from dex import (BlobCacheConfig, Client, ClientOptions, IdReusePolicy, Registry,
                 StartFlowOptions, Worker, WorkerOptions, open_blob_cache)
from transfer import DETAIL, STATUS, Transfer, WarehouseTransfer

class Controller:
    def __init__(self, address: str = 'localhost:8801'):
        self.flow = WarehouseTransfer()
        self.registry = Registry([self.flow])
        self.cache = open_blob_cache(BlobCacheConfig('.dex-blob-cache', 1 << 28))
        self.client = Client(self.registry, self.cache, ClientOptions(server_address=address))
        self.worker = Worker(self.registry, self.cache, WorkerOptions(server_address=address))
        self.thread = threading.Thread(target=self.worker.start)
        self.thread.start()
        self.worker.wait_pull_registered(timeout=30)

    def start(self, transfer_id: str, transfer: Transfer) -> str:
        if not transfer_id or not transfer.product or not transfer.source or not transfer.destination:
            raise ValueError('ID, product and warehouses are required')
        if transfer.source == transfer.destination or transfer.quantity <= 0:
            raise ValueError('Warehouses must differ and quantity must be positive')
        options = StartFlowOptions(request_id=transfer_id, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW)
        options = options.with_attribute(STATUS, 'in progress')
        self.client.start_flow(self.flow, transfer_id, transfer, options)
        return transfer_id

    def state(self, transfer_id: str) -> dict:
        values = self.client.get_attributes(transfer_id, STATUS, DETAIL)
        return {'status': values.get(STATUS), 'detail': values.get(DETAIL)}

    def close(self) -> None:
        self.worker.close()
        self.thread.join()
        self.client.close()
        self.cache.close()

if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest='action', required=True)
    start = sub.add_parser('start')
    start.add_argument('id'); start.add_argument('product'); start.add_argument('source')
    start.add_argument('destination'); start.add_argument('quantity', type=int)
    start.add_argument('--note', default='')
    state = sub.add_parser('state'); state.add_argument('id')
    sub.add_parser('serve')
    args = parser.parse_args()
    controller = Controller()
    try:
        if args.action == 'start':
            print(controller.start(args.id, Transfer(args.product, args.source, args.destination, args.quantity, args.note)))
        elif args.action == 'state':
            print(controller.state(args.id))
        else:
            try:
                threading.Event().wait()
            except KeyboardInterrupt:
                pass
    finally:
        controller.close()
