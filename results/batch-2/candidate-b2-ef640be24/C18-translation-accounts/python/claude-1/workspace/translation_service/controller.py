"""Minimal controller: starts the service, triggers every user action, reads its state.

Library use:    async with run_application() as app: controller = TranslationController(app)
Command line:   python -m translation_service.controller worker
                python -m translation_service.controller submit CUSTOMER DOCUMENT [SRC TGT]
                python -m translation_service.controller close ACCOUNT
                python -m translation_service.controller loads
                python -m translation_service.controller submission SUBMISSION_ID
"""

import argparse
import asyncio
import json
import sys
from dataclasses import asdict, dataclass
from uuid import uuid4

from dex import (
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    RpcLockConflictError,
    StartFlowOptions,
)

from translation_service.app import Application, run_application
from translation_service.document_submission_flow import (
    ACCOUNT_ID,
    OFFER_ATTEMPTS,
    SUBMISSION_STATUS,
    TRANSLATION_ID,
)
from translation_service.models import (
    VENDOR_ACCOUNT_COUNT,
    AccountLoad,
    AccountState,
    CloseIntakeResult,
    SubmissionRequest,
    account_flow_id,
)
from translation_service.vendor_account_flow import ACCOUNT_STATE


@dataclass(frozen=True)
class SubmissionView:
    submission_id: str
    status: str
    translation_id: str
    account_id: str
    offer_attempts: int


class TranslationController:
    def __init__(self, app: Application) -> None:
        self._client = app.client
        self._flows = app.flows

    async def submit_document(
        self,
        customer_id: str,
        document_id: str,
        source_language: str = "en",
        target_language: str = "de",
        submission_id: str | None = None,
    ) -> str:
        """Return the submission number at once; delivery to the account happens durably.

        Pass the same submission_id to repeat a submit safely (e.g. after a timeout).
        """
        submission_id = submission_id or f"sub-{uuid4().hex}"
        request = SubmissionRequest(
            submission_id, customer_id, document_id, source_language, target_language
        )
        try:
            await self._client.start_flow(
                self._flows.submission,
                submission_id,
                request,
                StartFlowOptions(
                    request_id=f"submit-{submission_id}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ValueError(f"submission number {submission_id} is already used") from error
        return submission_id

    async def close_account_intake(self, account_id: str) -> CloseIntakeResult | None:
        """Close the account's current intake. None: the account is already shut down."""
        for _ in range(10):
            try:
                return await self._client.invoke_rpc(
                    self._flows.account.close_account_intake, account_flow_id(account_id)
                )
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                return None
            except RpcLockConflictError:
                await asyncio.sleep(0.1)  # the account is busy dispatching
        raise TimeoutError(f"account {account_id} stayed busy; closing the intake is not confirmed")

    async def get_account_load(self, account_id: str) -> AccountLoad:
        try:
            values = await self._client.get_attributes(account_flow_id(account_id), ACCOUNT_STATE)
        except FlowNotFoundError:
            return AccountLoad(account_id, 0, 0, False)
        state = values.get(ACCOUNT_STATE) or AccountState()
        return AccountLoad(account_id, state.waiting, len(state.running), state.closed)

    async def get_all_account_loads(self) -> list[AccountLoad]:
        return [
            await self.get_account_load(str(number))
            for number in range(1, VENDOR_ACCOUNT_COUNT + 1)
        ]

    async def get_submission(self, submission_id: str) -> SubmissionView | None:
        try:
            values = await self._client.get_attributes(
                submission_id, SUBMISSION_STATUS, TRANSLATION_ID, ACCOUNT_ID, OFFER_ATTEMPTS
            )
        except FlowNotFoundError:
            return None
        return SubmissionView(
            submission_id,
            values.get(SUBMISSION_STATUS, "offering"),
            values.get(TRANSLATION_ID, ""),
            values.get(ACCOUNT_ID, ""),
            values.get(OFFER_ATTEMPTS, 0),
        )


async def _main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="translation_service.controller")
    parser.add_argument("--server", default="127.0.0.1:8801", help="Dex Server address")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Worker until interrupted")
    submit = commands.add_parser("submit")
    submit.add_argument("customer_id")
    submit.add_argument("document_id")
    submit.add_argument("source_language", nargs="?", default="en")
    submit.add_argument("target_language", nargs="?", default="de")
    close = commands.add_parser("close")
    close.add_argument("account_id")
    commands.add_parser("loads")
    submission = commands.add_parser("submission")
    submission.add_argument("submission_id")
    args = parser.parse_args(argv)

    async with run_application(args.server, run_worker=args.command == "worker") as app:
        controller = TranslationController(app)
        if args.command == "worker":
            await asyncio.Event().wait()
        elif args.command == "submit":
            print(await controller.submit_document(
                args.customer_id, args.document_id, args.source_language, args.target_language
            ))
        elif args.command == "close":
            print(json.dumps(asdict(r) if (r := await controller.close_account_intake(args.account_id)) else None))
        elif args.command == "loads":
            print(json.dumps([asdict(load) for load in await controller.get_all_account_loads()], indent=2))
        else:
            view = await controller.get_submission(args.submission_id)
            print(json.dumps(asdict(view) if view else None))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(asyncio.run(_main(sys.argv[1:])))
    except KeyboardInterrupt:
        pass
