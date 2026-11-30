"""The provided translation vendor service, called over HTTP at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

from translation_accounts.translation_document import (
    VENDOR_ACCOUNT_FLOW_IDS,
    TranslationDocument,
    choose_vendor_account_flow_id,
)

# The vendor documents that a translation can take hours; the HTTP wait covers that.
VENDOR_TRANSLATION_TIMEOUT = timedelta(hours=8)
# Each account runs up to 25 translations; each blocks one thread for its whole call.
MAX_CONCURRENT_VENDOR_TRANSLATIONS = len(VENDOR_ACCOUNT_FLOW_IDS) * 25


class VendorServiceError(RuntimeError):
    """The vendor refused or failed the call; the Step retry policy decides what happens next."""


class VendorService:
    def __init__(self, base_url: str | None = None) -> None:
        self.base_url = (base_url or os.environ["DEX_TEST_SERVICES_URL"]).rstrip("/")
        # The default executor has far fewer threads than translations that run at once.
        self.executor = ThreadPoolExecutor(
            max_workers=MAX_CONCURRENT_VENDOR_TRANSLATIONS, thread_name_prefix="vendor-translation"
        )

    async def translate(self, document: TranslationDocument) -> str:
        """Translates one document under its account and returns the vendor job ID."""
        body = {
            # From the document, so a later account run that reuses child Flow IDs cannot repeat it.
            "idempotency_key": f"translate-{document.submission_number}",
            "account": choose_vendor_account_flow_id(document.customer_id),
            "submission_number": document.submission_number,
            "customer_id": document.customer_id,
            "document_name": document.document_name,
            "target_language": document.target_language,
        }
        response = await asyncio.get_running_loop().run_in_executor(
            self.executor, self._post_json, "/vendor/translations", body
        )
        return str(response["vendor_job_id"])

    def _post_json(self, path: str, body: dict[str, str]) -> dict[str, object]:
        request = urllib.request.Request(
            self.base_url + path,
            data=json.dumps(body).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(request, timeout=VENDOR_TRANSLATION_TIMEOUT.total_seconds()) as response:
                return json.loads(response.read())
        except urllib.error.HTTPError as error:
            raise VendorServiceError(f"vendor returned {error.code}: {error.read()!r}") from error
