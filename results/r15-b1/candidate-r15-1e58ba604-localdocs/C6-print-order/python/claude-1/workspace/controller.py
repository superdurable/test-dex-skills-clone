"""Controller. Usage:
  python controller.py start order.json     # start an order (flow id = order number)
  python controller.py status ORDER_NUMBER  # rendering / ready / failed + packing summary
order.json: {"order_number": "ORD-1", "photos": [{"photo_id","print_size","paper_type"}, ...]}
"""
import asyncio, dataclasses, json, sys

from dex import AsyncClient, BlobCacheConfig, ClientOptions, StartFlowOptions, open_blob_cache
from app import FLOW, REGISTRY, server_address
from order_flow import ORDER_STATUS, PACKING_SUMMARY, OrderInput, Photo


def parse_order(data: dict) -> OrderInput:
    photos = [Photo(p["photo_id"], p["print_size"], p["paper_type"]) for p in data["photos"]]
    if not 1 <= len(photos) <= 200:
        raise ValueError("an order has 1 to 200 photos")
    return OrderInput(str(data["order_number"]), photos)


async def start_order(client: AsyncClient, order: OrderInput) -> str:
    # Request ID derived from the order number: a repeated start of the same order is ignored.
    opts = StartFlowOptions(request_id=f"start-{order.order_number}",
                            ignore_already_started=True
                            ).with_attribute(ORDER_STATUS, "rendering")
    return await client.start_flow(FLOW, order.order_number, order, opts)


async def order_state(client: AsyncClient, order_number: str) -> dict:
    values = await client.get_attributes(order_number, ORDER_STATUS, PACKING_SUMMARY)
    summary = values.get(PACKING_SUMMARY)
    return {"order_number": order_number,
            "status": values.get(ORDER_STATUS, "rendering"),
            "packing_summary": dataclasses.asdict(summary) if summary else None}


async def main(argv: list[str]) -> None:
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache-client", 1 << 28))
    client = AsyncClient(REGISTRY, cache, ClientOptions(server_address=server_address()))
    try:
        if argv[0] == "start":
            order = parse_order(json.load(open(argv[1])))
            print(json.dumps({"run_id": await start_order(client, order)}))
        else:
            print(json.dumps(await order_state(client, argv[1]), indent=2))
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1:]))
