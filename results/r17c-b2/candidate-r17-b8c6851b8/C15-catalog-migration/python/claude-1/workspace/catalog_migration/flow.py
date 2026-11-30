"""Catalog migration Flow.

Two Steps run concurrently inside one Flow (one Flow per migration):
  * ReadPages  - fetches export pages as fast as the back-pressure window allows
                 and publishes each page to the PAGES Channel.
  * ReceivePage/WriteChunk - consume pages strictly in order, one record per
                 call to the new catalog.
"""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Context, Attribute, Channel, Flow, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepOptions, Wait, dead_end, force_complete, go_to,
    go_to_many, StepMovement,
)

READ_AHEAD_PAGES = 50      # max pages read but not fully written (bounds Flow state)
WRITE_CHUNK = 50           # records per Execute; progress is committed per chunk


def base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


@dataclass(frozen=True)
class MigrationRequest:
    migration_number: int
    branch_id: str


@dataclass(frozen=True)
class Rec:
    record_number: int
    title: str
    refers_to_record_number: int | None = None


@dataclass(frozen=True)
class Page:
    records: list[Rec] = field(default_factory=list)
    last: bool = False


@dataclass(frozen=True)
class ReadInput:
    branch_id: str
    cursor: str | None = None
    records_read: int = 0
    in_flight: int = 0       # pages published and not yet acknowledged by the writer


@dataclass(frozen=True)
class WriteInput:
    branch_id: str
    records: list[Rec]
    offset: int
    written_base: int        # records written before this page
    last: bool


@dataclass(frozen=True)
class ReceiveInput:
    branch_id: str


@dataclass(frozen=True)
class MigrationResult:
    records_read: int
    records_written: int


RECORDS_READ = Attribute("records-read", int)
RECORDS_WRITTEN = Attribute("records-written", int)
PAGES = Channel("pages", Page)
ACKS = Channel("page-acks", int)

_http: httpx.AsyncClient | None = None


def http() -> httpx.AsyncClient:
    global _http
    if _http is None:
        _http = httpx.AsyncClient(timeout=httpx.Timeout(120.0))
    return _http


class WriteChunk(Step[WriteInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=30),
                           heartbeat_timeout=timedelta(minutes=5))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: WriteInput
    ) -> StepDecision:
        end = min(len(input.records), input.offset + WRITE_CHUNK)
        for rec in input.records[input.offset:end]:
            r = await http().post(f"{base_url()}/new-catalog/records", json={
                "record_number": rec.record_number,
                "branch_id": input.branch_id,
                "title": rec.title,
                "refers_to_record_number": rec.refers_to_record_number,
            })
            r.raise_for_status()  # error -> retry; repeated writes are ignored by the catalog
        total_written = input.written_base + end
        RECORDS_WRITTEN.set(context, total_written)
        if end < len(input.records):
            return go_to(self, WriteInput(input.branch_id, input.records, end,
                                          input.written_base, input.last))
        if input.last:
            read = RECORDS_READ.get(context) or 0
            return force_complete(MigrationResult(read, total_written))
        ACKS.publish(context, 1)
        return go_to(ReceivePage, ReceiveInput(input.branch_id))


class ReceivePage(Step[ReceiveInput]):
    def wait_for(self, context: Context, input: ReceiveInput) -> Wait:
        return Wait.until(PAGES.for_one())

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ReceiveInput
    ) -> StepDecision:
        page = PAGES.results(context)[0]
        base = RECORDS_WRITTEN.get(context) or 0
        return go_to(WriteChunk, WriteInput(input.branch_id, page.records, 0, base, page.last))


class ReadPages(Step[ReadInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=10),
                           heartbeat_timeout=timedelta(minutes=10))

    def wait_for(self, context: Context, input: ReadInput) -> Wait:
        if input.in_flight >= READ_AHEAD_PAGES:
            return Wait.until(ACKS.at_least(1))      # window full: wait for the writer
        return Wait.until(ACKS.at_most(1000))        # drain acks, ready immediately

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: ReadInput
    ) -> StepDecision:
        in_flight = input.in_flight - len(ACKS.results(context))
        if in_flight >= READ_AHEAD_PAGES:
            return go_to(self, ReadInput(input.branch_id, input.cursor, input.records_read, in_flight))
        params = {"cursor": input.cursor} if input.cursor is not None else None
        r = await http().get(f"{base_url()}/old-catalog/branches/{input.branch_id}/export",
                             params=params)
        r.raise_for_status()
        body = r.json()
        recs = [Rec(x["record_number"], x["title"], x.get("refers_to_record_number"))
                for x in body["records"]]
        nxt = body.get("next_cursor")
        total = input.records_read + len(recs)
        RECORDS_READ.set(context, total)
        PAGES.publish(context, Page(recs, nxt is None))
        if nxt is None:
            return dead_end()
        return go_to(self, ReadInput(input.branch_id, nxt, total, in_flight + 1))


class MigrationFlow(Flow[MigrationRequest]):
    def __init__(self) -> None:
        self.read_pages = ReadPages()
        self.receive_page = ReceivePage()
        self.write_chunk = WriteChunk()
        self.start = _Start(self.read_pages, self.receive_page)

    def get_steps(self) -> StepList[MigrationRequest]:
        return StepList.start_step(self.start).other_steps(
            self.read_pages, self.receive_page, self.write_chunk)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(RECORDS_READ, RECORDS_WRITTEN, PAGES, ACKS)


class _Start(Step[MigrationRequest]):
    def __init__(self, reader: ReadPages, receiver: ReceivePage) -> None:
        self._reader = reader
        self._receiver = receiver

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: MigrationRequest
    ) -> StepDecision:
        RECORDS_READ.set(context, 0)
        RECORDS_WRITTEN.set(context, 0)
        return go_to_many(
            StepMovement.of(ReadPages, ReadInput(input.branch_id)),
            StepMovement.of(ReceivePage, ReceiveInput(input.branch_id)),
        )


MIGRATION_FLOW = MigrationFlow()
