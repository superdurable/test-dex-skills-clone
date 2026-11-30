"""Stand-ins for external services: fixed results, no real calls."""


class FixedScoringService:
    """Scoring service stub. Every sheet scores 75; a scan ref containing 'unscorable' fails."""

    async def score_sheet(self, scan_ref: str, idempotency_key: str) -> int:
        if "unscorable" in scan_ref:
            raise RuntimeError("scoring service rejected the scan")
        return 75
