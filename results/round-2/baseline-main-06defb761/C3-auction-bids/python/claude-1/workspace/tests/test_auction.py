import asyncio
from datetime import timedelta
from uuid import uuid4

import pytest
import pytest_asyncio

from auction.app import start_application
from auction.controller import AuctionController
from auction.flow import AuctionFlow

ADDR = "127.0.0.1:8801"
WAIT = timedelta(seconds=45)


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def app(tmp_path_factory):
    flow = AuctionFlow(inactivity_limit=timedelta(seconds=3), retained_bids=120)
    a = await start_application(ADDR, str(tmp_path_factory.mktemp("blob")), flow)
    yield a
    await a.close()


async def new_lot(app):
    c = AuctionController(app, uuid4().hex)
    await c.start_auction()
    return c


@pytest.mark.asyncio(loop_scope="session")
async def test_invalid_refused_concurrent_valid_kept_and_end(app):
    c = await new_lot(app)
    for who, amt in [(None, "5"), ("  ", "5"), ("a", None), ("a", "0"), ("a", "-3"), ("a", "x")]:
        r = await c.place_bid(who, amt)
        assert not r.accepted and r.reason
    results = await asyncio.gather(*[c.place_bid(f"b{i}", i + 1) for i in range(60)])
    assert all(r.accepted for r in results)
    assert (await c.end_auction("done")).accepted
    res = await app.client.wait_for_flow(c.flow_id, WAIT)
    assert res.status.name == "COMPLETED"
    st = await c.get_status()
    assert (st.state, st.closing_note) == ("ended", "done")
    p1 = await c.get_bids_page()
    assert p1.total_accepted == 60 and len(p1.bids) == 50
    assert [b.sequence for b in p1.bids] == list(range(59, 9, -1))
    p2 = await c.get_bids_page(p1.next_cursor)
    assert [b.sequence for b in p2.bids] == list(range(9, -1, -1)) and p2.next_cursor is None
    assert sorted(b.amount_cents for b in p1.bids + p2.bids) == [100 * (i + 1) for i in range(60)]
    assert not (await c.place_bid("late", 5)).accepted


@pytest.mark.asyncio(loop_scope="session")
async def test_retention_and_pages(app):
    c = await new_lot(app)
    for i in range(200):
        assert (await c.place_bid("x", "1.50")).accepted
    await c.end_auction()
    await app.client.wait_for_flow(c.flow_id, WAIT)
    seqs, cur = [], None
    while True:
        page = await c.get_bids_page(cur)
        seqs += [b.sequence for b in page.bids]
        cur = page.next_cursor
        if cur is None:
            break
    assert seqs == list(range(199, 79, -1))  # newest 120 kept


@pytest.mark.asyncio(loop_scope="session")
async def test_unsold_after_quiet_and_bid_restarts(app):
    c = await new_lot(app)
    res = await app.client.wait_for_flow(c.flow_id, WAIT)
    assert (await c.get_status()).state == "unsold" and res.status.name == "COMPLETED"
    c2 = await new_lot(app)
    await asyncio.sleep(2)  # within the 3s limit; bid must restart the clock
    assert (await c2.place_bid("a", 1)).accepted
    await asyncio.sleep(2)
    assert (await c2.get_status()).state == "open"
    await app.client.wait_for_flow(c2.flow_id, WAIT)
    assert (await c2.get_status()).state == "unsold"
    assert (await c2.get_bids_page()).total_accepted == 1
