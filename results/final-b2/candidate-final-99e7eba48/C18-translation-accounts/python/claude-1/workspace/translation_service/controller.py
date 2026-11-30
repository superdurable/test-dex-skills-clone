"""Minimal controller: starts the process, triggers every user action, reads state.

  python -m translation_service.controller --server 127.0.0.1:PORT demo
  python -m translation_service.controller --server ... submit CUSTOMER DOC_ID "text"
  python -m translation_service.controller --server ... accounts
  python -m translation_service.controller --server ... status TRANSLATION_NUMBER
  python -m translation_service.controller --server ... close-account vendor-account-0
  python -m translation_service.controller --server ... stop TRANSLATION_NUMBER
"""

from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
import uuid

from dex import (
    AsyncClient,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    StartFlowOptions,
    StopFlowOptions,
)

from .app import Application, run_application
from .clients import invoke_rpc_retrying_lock_conflicts
from .models import (
    AccountLoad,
    AccountPolicy,
    TranslationRequest,
    TranslationView,
    all_account_ids,
)
from .translation_job import JOB_ACCOUNT, JOB_RESULT, JOB_STATUS
from .vendor_account import LEDGER


class TranslationController:
    def __init__(self, app: Application) -> None:
        self._app = app
        self._client: AsyncClient = app.client

    # ---- user actions ------------------------------------------------------

    async def submit_document(self, request: TranslationRequest) -> str:
        """Returns the translation (= submission) number at once; the job owns the rest."""
        number = f"translation-{uuid.uuid4().hex[:12]}"
        options = StartFlowOptions(
            request_id=number,
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        last_error: Exception | None = None
        for _ in range(3):  # same Flow ID and Request ID: a retry cannot duplicate
            try:
                await self._client.start_flow(self._app.job_flow, number, request, options)
                return number
            except FlowAlreadyStartedError:
                raise
            except OSError as error:  # transport trouble: outcome unknown, replay is safe
                last_error = error
        raise RuntimeError("submission not confirmed") from last_error

    async def close_account_intake(self, account_id: str) -> bool:
        """False when the account has no open intake (nothing to close)."""
        try:
            return await invoke_rpc_retrying_lock_conflicts(
                self._client, self._app.account_flow.close_account_intake, account_id
            )
        except FlowNotActiveOrNotFoundError:
            return False

    async def stop_translation(self, translation_number: str) -> bool:
        try:
            await self._client.stop_flow(translation_number, StopFlowOptions(reason="operator"))
            return True
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            return False

    # ---- reads -------------------------------------------------------------

    async def get_translation(self, translation_number: str) -> TranslationView | None:
        try:
            info = await self._client.describe_flow(translation_number)
            values = await self._client.get_attributes(
                translation_number, JOB_STATUS, JOB_ACCOUNT, JOB_RESULT
            )
        except FlowNotFoundError:
            return None
        return TranslationView(
            translation_number,
            info.status.value,
            values.get(JOB_STATUS, "offering"),
            values.get(JOB_ACCOUNT, ""),
            values.get(JOB_RESULT),
        )

    async def get_account_load(self, account_id: str) -> AccountLoad:
        try:
            info = await self._client.describe_flow(account_id)
            values = await self._client.get_attributes(account_id, LEDGER)
        except FlowNotFoundError:
            return AccountLoad(account_id, "closed", 0, 0)
        ledger = values.get(LEDGER)
        if info.status is not FlowStatus.RUNNING:
            return AccountLoad(account_id, "closed", 0, 0)
        if ledger is None:
            return AccountLoad(account_id, "open", 0, 0)
        state = "closing" if ledger.closing else "open"
        return AccountLoad(account_id, state, len(ledger.waiting), len(ledger.running))

    async def get_account_loads(self) -> list[AccountLoad]:
        return [await self.get_account_load(a) for a in all_account_ids(self._app.policy)]


def _show(value: object) -> None:
    print(json.dumps(value, default=lambda o: dataclasses.asdict(o), indent=2))


async def _demo(controller: TranslationController) -> None:
    numbers = [
        await controller.submit_document(
            TranslationRequest(f"customer-{i}", f"doc-{i}", "de", "en", f"text {i}")
        )
        for i in range(6)
    ]
    for number in numbers:
        for _ in range(60):
            view = await controller.get_translation(number)
            if view and view.flow_status != "running":
                break
            await asyncio.sleep(0.5)
        _show(await controller.get_translation(number))
    _show(await controller.get_account_loads())
    _show({"closed": await controller.close_account_intake("vendor-account-0")})


async def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", required=True, help="Dex Server address printed by dexcli dev")
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("serve")
    sub.add_parser("demo")
    sub.add_parser("accounts")
    p = sub.add_parser("submit")
    p.add_argument("customer_id")
    p.add_argument("document_id")
    p.add_argument("text")
    for name in ("status", "stop", "close-account"):
        sub.add_parser(name).add_argument("target")
    args = parser.parse_args()

    async with run_application(args.server, AccountPolicy()) as app:
        controller = TranslationController(app)
        match args.command:
            case "serve":
                await asyncio.Event().wait()
            case "demo":
                await _demo(controller)
            case "accounts":
                _show(await controller.get_account_loads())
            case "submit":
                _show(
                    await controller.submit_document(
                        TranslationRequest(args.customer_id, args.document_id, "de", "en", args.text)
                    )
                )
            case "status":
                _show(await controller.get_translation(args.target))
            case "stop":
                _show(await controller.stop_translation(args.target))
            case "close-account":
                _show(await controller.close_account_intake(args.target))


if __name__ == "__main__":
    asyncio.run(main())
