"""A minimal controller: start a digitization, stop it, and read each kind's progress."""

from __future__ import annotations

import os
from dataclasses import dataclass

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    Registry,
    open_blob_cache,
)

from archive_digitization.archive_digitization_flow import (
    CLEANUP_BOXES_DONE,
    CLEANUP_STOPPED_EARLY,
    OCR_BOXES_DONE,
    OCR_STOPPED_EARLY,
    ArchiveDigitizationFlow,
    DigitizationRequest,
)
from archive_digitization.digitization_services import (
    ColorCorrectionService,
    OcrService,
)


@dataclass(frozen=True)
class KindProgress:
    boxes_done: int
    stopped_early: bool


@dataclass(frozen=True)
class DigitizationProgress:
    text_recognition: KindProgress
    image_clean_up: KindProgress


def digitization_flow_id(collection_id: str) -> str:
    return f"digitize-{collection_id}"


class ArchiveDigitizationController:
    def __init__(self, client: Client, flow: ArchiveDigitizationFlow) -> None:
        self.client = client
        self.flow = flow

    def start_digitization(self, request: DigitizationRequest) -> str:
        """Starts one digitization per collection; starting it again starts nothing new."""
        flow_id = digitization_flow_id(request.collection_id)
        try:
            self.client.start_flow(self.flow, flow_id, request)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def stop_digitization(self, collection_id: str) -> None:
        """The archivist's stop: each kind finishes its current box and starts no other."""
        self.client.invoke_rpc(self.flow.stop_digitization, digitization_flow_id(collection_id))

    def read_progress(self, collection_id: str) -> DigitizationProgress:
        """Reads how many boxes each kind has done and whether it stopped early."""
        values = self.client.get_attributes(
            digitization_flow_id(collection_id),
            OCR_BOXES_DONE,
            OCR_STOPPED_EARLY,
            CLEANUP_BOXES_DONE,
            CLEANUP_STOPPED_EARLY,
        )
        return DigitizationProgress(
            text_recognition=KindProgress(
                boxes_done=values.get(OCR_BOXES_DONE, 0),
                stopped_early=values.get(OCR_STOPPED_EARLY, False),
            ),
            image_clean_up=KindProgress(
                boxes_done=values.get(CLEANUP_BOXES_DONE, 0),
                stopped_early=values.get(CLEANUP_STOPPED_EARLY, False),
            ),
        )


def new_archive_digitization_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> ArchiveDigitizationController:
    flow = ArchiveDigitizationFlow(OcrService(), ColorCorrectionService())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/archive-digitization", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return ArchiveDigitizationController(client, flow)
