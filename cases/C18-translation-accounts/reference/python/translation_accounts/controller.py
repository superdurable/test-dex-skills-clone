"""A minimal controller: submit documents, close an account's intake, and read each account's load."""

from __future__ import annotations

import asyncio
import os
import uuid
from dataclasses import dataclass

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    PullWorkerOptions,
    Registry,
    WorkerOptions,
    open_blob_cache,
)

from translation_accounts.dex_handles import DexHandles
from translation_accounts.submit_document_flow import SubmitDocumentFlow
from translation_accounts.translate_document_flow import TranslateDocumentFlow
from translation_accounts.translation_document import (
    VENDOR_ACCOUNT_FLOW_IDS,
    TranslationDocument,
    VendorAccountLoad,
)
from translation_accounts.vendor_account_flow import VendorAccountFlow
from translation_accounts.vendor_service import MAX_CONCURRENT_VENDOR_TRANSLATIONS, VendorService


@dataclass(frozen=True)
class DocumentSubmissionRequest:
    customer_id: str
    document_name: str
    target_language: str


class TranslationController:
    def __init__(
        self,
        client: AsyncClient,
        vendor_account_flow: VendorAccountFlow,
        submit_document_flow: SubmitDocumentFlow,
    ) -> None:
        self.client = client
        self.vendor_account_flow = vendor_account_flow
        self.submit_document_flow = submit_document_flow

    async def submit_document(self, request: DocumentSubmissionRequest) -> str:
        """Returns the submission number at once; the submission Flow offers the document durably."""
        submission_number = f"submission-{uuid.uuid4()}"
        document = TranslationDocument(
            submission_number=submission_number,
            customer_id=request.customer_id,
            document_name=request.document_name,
            target_language=request.target_language,
        )
        await self.client.start_flow(self.submit_document_flow, submission_number, document)
        return submission_number

    async def close_account_intake(self, account_flow_id: str) -> None:
        """Closes the account's current intake; the next document sent to it opens a new run."""
        await self.client.invoke_rpc(self.vendor_account_flow.close_intake, account_flow_id)

    async def describe_accounts(self) -> dict[str, VendorAccountLoad]:
        """Reads waiting and in-progress counts for every account; an account never opened reads as empty."""
        loads: dict[str, VendorAccountLoad] = {}
        for account_flow_id in VENDOR_ACCOUNT_FLOW_IDS:
            try:
                loads[account_flow_id] = await self.client.invoke_rpc(
                    self.vendor_account_flow.describe_account_load, account_flow_id
                )
            except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
                loads[account_flow_id] = VendorAccountLoad(0, 0, False)
        return loads


async def run_translation_demo(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> None:
    """Walks through every user action once."""
    handles = DexHandles()
    translate_document_flow = TranslateDocumentFlow(VendorService())
    vendor_account_flow = VendorAccountFlow(handles, translate_document_flow)
    submit_document_flow = SubmitDocumentFlow(handles, vendor_account_flow)
    registry = Registry(
        [translate_document_flow, vendor_account_flow, submit_document_flow],
        allow_async_handlers=True,
    )
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/translation-accounts", max_bytes=1 << 28)
    )
    # All translations run at once for hours, plus room for short Steps; the CPU-count default queues them.
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server_address,
            pull=PullWorkerOptions(max_concurrent_tasks=MAX_CONCURRENT_VENDOR_TRANSLATIONS + 28),
        ),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    handles.bind(client, submit_document_flow)
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = TranslationController(client, vendor_account_flow, submit_document_flow)
        submission_number = await controller.submit_document(
            DocumentSubmissionRequest("customer-17", "contract.docx", "de")
        )
        print("submission number", submission_number)
        print("account loads", await controller.describe_accounts())
        await controller.close_account_intake("vendor-account-0")
        print("account loads after close", await controller.describe_accounts())
    finally:
        await worker.close()
        await worker_task


if __name__ == "__main__":
    asyncio.run(run_translation_demo())
