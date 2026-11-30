"""Controller demo: python demo.py [server_address]. Needs a running `dexcli dev`."""

import asyncio
import sys
from datetime import timedelta
from uuid import uuid4

from survey.app import SurveyApp
from survey.fieldwork_flow import FieldworkRequest
from survey.study_flow import StudyRequest

WAIT = timedelta(seconds=60)


async def main(address: str) -> None:
    app = SurveyApp(address)
    await app.start()
    run = uuid4().hex[:6]
    try:
        # Full study: waits for every panel; one panel fails.
        full = f"F{run}"
        await app.start_study(StudyRequest(full, "q-brand", "full", ["north", "south-fail", "east"]))
        print("full report:", await app.wait_for_study(full, WAIT))

        # Quick study: 5 panels -> quorum 3; two panels never finish and get stopped.
        quick = f"Q{run}"
        await app.start_study(
            StudyRequest(quick, "q-brand", "quick", ["a", "b", "c", "slow-1", "slow-2"])
        )
        print("quick report:", await app.wait_for_study(quick, WAIT))

        # Invalid study (1 panel): rejected by the flow.
        bad = f"B{run}"
        await app.start_study(StudyRequest(bad, "q", "full", ["only"]))
        await asyncio.sleep(2)
        print("invalid progress:", await app.get_study_progress(bad))

        # Other teams: direct fieldwork, read, stop, retry.
        direct = FieldworkRequest(f"D{run}-1", "slow-direct", "q-direct")
        await app.start_fieldwork_directly(direct)
        await app.stop_fieldwork(direct.fieldwork_number)
        print("direct outcome after stop:", await app.get_fieldwork_outcome(direct.fieldwork_number))
        await app.retry_fieldwork(FieldworkRequest(direct.fieldwork_number, "panel-ok", "q-direct"))
    finally:
        await app.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
