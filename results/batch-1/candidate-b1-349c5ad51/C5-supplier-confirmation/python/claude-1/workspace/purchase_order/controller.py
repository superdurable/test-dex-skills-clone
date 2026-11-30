"""Minimal controller: runs the Worker, starts the process, triggers each user
action and reads the outcome. Usage: python -m purchase_order.controller --help
"""

import argparse
import asyncio
import os

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import (
    FULFILMENT_REFERENCE,
    NOTE,
    STATUS,
    STATUS_AWAITING,
    Answer,
    AnswerReceipt,
    FulfilmentService,
    PurchaseOrderOutcome,
    PurchaseOrderRequest,
    SupplierPurchaseOrderFlow,
)


def flow_id_for(purchase_order_id: str) -> str:
    return f"purchase-order-{purchase_order_id}"


class PurchaseOrderController:
    def __init__(self, client: AsyncClient, flow: SupplierPurchaseOrderFlow) -> None:
        self.client = client
        self.flow = flow

    async def place_purchase_order(self, purchase_order_id: str, supplier_id: str) -> str:
        request = PurchaseOrderRequest(purchase_order_id, supplier_id)
        options = StartFlowOptions(
            request_id=f"place-{purchase_order_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            return await self.client.start_flow(
                self.flow, flow_id_for(purchase_order_id), request, options
            )
        except FlowAlreadyStartedError:
            raise ValueError(f"purchase order {purchase_order_id} already exists") from None

    async def confirm(self, purchase_order_id: str, note: str) -> AnswerReceipt:
        return await self._answer(self.flow.confirm_purchase_order, purchase_order_id, note)

    async def decline(self, purchase_order_id: str, note: str) -> AnswerReceipt:
        return await self._answer(self.flow.decline_purchase_order, purchase_order_id, note)

    async def cancel(self, purchase_order_id: str, note: str) -> AnswerReceipt:
        return await self._answer(self.flow.cancel_purchase_order, purchase_order_id, note)

    async def get_outcome(self, purchase_order_id: str) -> PurchaseOrderOutcome:
        """Readable by suppliers and buyers while open and after closing."""
        values = await self.client.get_attributes(
            flow_id_for(purchase_order_id), STATUS, NOTE, FULFILMENT_REFERENCE
        )
        return PurchaseOrderOutcome(
            purchase_order_id,
            values.get(STATUS, "") or STATUS_AWAITING,
            values.get(NOTE, ""),
        )

    async def _answer(self, rpc_method, purchase_order_id: str, note: str) -> AnswerReceipt:  # type: ignore[no-untyped-def]
        try:
            return await self.client.invoke_rpc(
                rpc_method, flow_id_for(purchase_order_id), Answer(note)
            )
        except FlowNotActiveOrNotFoundError:
            # The run closed first: a late answer changes nothing.
            outcome = await self.get_outcome(purchase_order_id)
            return AnswerReceipt(False, outcome.status)


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "localhost:7233"))
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("worker", help="run the Worker until interrupted")
    for name in ("start", "confirm", "decline", "cancel", "status"):
        p = sub.add_parser(name)
        p.add_argument("purchase_order_id")
        if name == "start":
            p.add_argument("--supplier", default="supplier-1")
        elif name != "status":
            p.add_argument("--note", default="")
    args = parser.parse_args()

    flow = SupplierPurchaseOrderFlow(FulfilmentService())
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 30))
    registry = Registry([flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    controller = PurchaseOrderController(client, flow)
    try:
        if args.command == "worker":
            worker = AsyncWorker(
                registry,
                cache,
                WorkerOptions(
                    server_address=args.server,
                    pull=PullWorkerOptions(max_concurrent_tasks=8),
                ),
            )
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("worker ready")
                await task
            finally:
                await worker.close()
        elif args.command == "start":
            print(await controller.place_purchase_order(args.purchase_order_id, args.supplier))
        elif args.command == "status":
            print(await controller.get_outcome(args.purchase_order_id))
        else:
            action = getattr(controller, args.command)
            print(await action(args.purchase_order_id, args.note))
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
