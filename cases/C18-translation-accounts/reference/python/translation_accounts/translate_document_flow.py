"""TranslateDocumentFlow: one tracked translation job, addressed by its own translation number."""

from __future__ import annotations

import asyncio
from datetime import timedelta

from dex import AsyncContext, Flow, Step, StepDecision, StepList, StepOptions, graceful_complete

from translation_accounts.translation_document import TranslatedDocument, TranslationDocument
from translation_accounts.vendor_service import VENDOR_TRANSLATION_TIMEOUT, VendorService

# Well inside the default one-minute heartbeat timeout.
VENDOR_HEARTBEAT_INTERVAL = timedelta(seconds=20)


# dex:group group-id:translate group-label:"Translate"
# dex:explanation text:"Send the document to the vendor and complete with the vendor job."
class TranslateWithVendor(Step[TranslationDocument]):
    def __init__(self, vendor: VendorService) -> None:
        self.vendor = vendor

    def get_step_options(self) -> StepOptions:
        # A translation can take hours; the attempt outlasts the vendor's HTTP wait.
        return StepOptions(execute_method_timeout=VENDOR_TRANSLATION_TIMEOUT + timedelta(minutes=10))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: TranslationDocument
    ) -> StepDecision:
        # The vendor call is keyed by the submission number: a retry, a repeated offer, or a restarted
        # child with the same Flow ID never sends another document under its key.
        translation = asyncio.ensure_future(self.vendor.translate(input))
        while True:
            done, _ = await asyncio.wait({translation}, timeout=VENDOR_HEARTBEAT_INTERVAL.total_seconds())
            if done:
                break
            # The vendor call is silent for hours; heartbeats report that this attempt is alive.
            await context.heartbeat()
        vendor_job_id = translation.result()
        return graceful_complete(TranslatedDocument(input.submission_number, vendor_job_id))


class TranslateDocumentFlow(Flow[TranslationDocument]):
    def __init__(self, vendor: VendorService) -> None:
        self.translate_with_vendor = TranslateWithVendor(vendor)

    def get_steps(self) -> StepList[TranslationDocument]:
        return StepList.start_step(self.translate_with_vendor)
