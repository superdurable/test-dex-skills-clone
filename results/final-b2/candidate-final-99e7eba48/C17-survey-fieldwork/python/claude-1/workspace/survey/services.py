"""Stand-ins for external services. They return fixed results; nothing is called."""

from dataclasses import dataclass


@dataclass(frozen=True)
class PanelProgress:
    finished: bool
    response_count: int = 0


class PanelService:
    """Fixed-result panel service.

    - a panel id containing "slow" never finishes (fieldwork keeps running);
    - a panel id containing "fail" always errors;
    - any other panel finishes at the first poll with 120 responses.
    """

    async def get_fieldwork_progress(self, panel_id: str, fieldwork_number: str) -> PanelProgress:
        if "fail" in panel_id:
            raise RuntimeError(f"panel {panel_id} rejected fieldwork {fieldwork_number}")
        if "slow" in panel_id:
            return PanelProgress(finished=False)
        return PanelProgress(finished=True, response_count=120)
