"""Stand-in for the external render service: returns a fixed result."""
from dataclasses import dataclass


@dataclass(frozen=True)
class RenderOutput:
    file_ref: str
    status: str


class RenderService:
    def render_photo(self, idempotency_key: str, photo_id: str, print_size: str, paper_type: str) -> RenderOutput:
        # A real service would take a few minutes and be keyed by idempotency_key.
        return RenderOutput(file_ref=f"rendered/{photo_id}_{print_size}_{paper_type}.tif", status="rendered")
