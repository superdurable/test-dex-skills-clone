"""Gives Steps what exists only after the Registry is built.

That is the process AsyncClient, and the SubmitDocumentFlow that VendorAccountFlow needs while
SubmitDocumentFlow needs VendorAccountFlow.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from dex import AsyncClient

if TYPE_CHECKING:
    from translation_accounts.submit_document_flow import SubmitDocumentFlow


class DexHandles:
    def __init__(self) -> None:
        self._client: AsyncClient | None = None
        self._submit_document_flow: SubmitDocumentFlow | None = None

    def bind(self, client: AsyncClient, submit_document_flow: SubmitDocumentFlow) -> None:
        """Called once by bootstrap, right after the client is constructed."""
        self._client = client
        self._submit_document_flow = submit_document_flow

    def client(self) -> AsyncClient:
        if self._client is None:
            raise RuntimeError("the Dex client is not bound yet")
        return self._client

    def submit_document_flow(self) -> SubmitDocumentFlow:
        if self._submit_document_flow is None:
            raise RuntimeError("the SubmitDocumentFlow is not bound yet")
        return self._submit_document_flow
