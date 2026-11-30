"""Stand-ins for external services. They return fixed results and call nothing real."""

import asyncio


class PanelService:
    """Asks the panel for the response count of one questionnaire."""

    async def fetch_response_count(self, panel: str, questionnaire: str) -> int:
        # Fixed results by panel id: "-fail" fails, "-slow" is still collecting
        # responses (it never answers during a demo), the rest answer at once.
        if panel.endswith("-fail"):
            raise RuntimeError(f"panel {panel} rejected the fieldwork")
        if panel.endswith("-slow"):
            await asyncio.sleep(30 * 24 * 3600)
        return 100 + sum(panel.encode()) % 400
