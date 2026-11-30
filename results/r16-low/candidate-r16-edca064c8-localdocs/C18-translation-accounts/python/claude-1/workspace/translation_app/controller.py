"""Minimal controller: starts the process, triggers every user action, reads state.

Library use (async):
    app = await TranslationController.start()      # connects Client and starts the Worker
    number = await app.submit_document("cust-1", "contract.docx", "de")
    await app.account_status("vendor-account-1")
    await app.close()

CLI (DEX_SERVER_ADDRESS, default 127.0.0.1:8801, must be a running Dex server):
    python -m translation_app.controller serve
    python -m translation_app.controller submit CUSTOMER DOCUMENT LANGUAGE
    python -m translation_app.controller accounts | account NAME | close-account NAME
    python -m translation_app.controller translation NUMBER | stop NUMBER | retry NUMBER
"""
from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
import signal
from uuid import uuid4

from dex import (
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, IdReusePolicy, StartFlowOptions,
    StopFlowOptions, StopType,
)

from . import config
from .app import Application, build
from .flows import JOB_REQUEST, JOB_STATUS, JOB_VENDOR_ID, STATE
from .models import DocumentRequest, SubmissionInput


class TranslationController:
    def __init__(self, app: Application) -> None:
        self.app = app

    @classmethod
    async def start(cls, address: str | None = None, run_worker: bool = True) -> "TranslationController":
        app = build(address)
        if run_worker:
            await app.start_worker(address or config.server_address())
        return cls(app)

    async def close(self) -> None:
        await self.app.close()

    # ---- user actions
    async def submit_document(self, customer_id: str, document_name: str, target_language: str) -> str:
        """Returns the submission number at once; the offer to the account continues durably."""
        number = "S-" + uuid4().hex[:12]
        doc = DocumentRequest(number, customer_id, document_name, target_language)
        await self.app.client.start_flow(
            self.app.deps.submission_flow, number, SubmissionInput(doc),
            StartFlowOptions(request_id="submit-" + number, ignore_already_started=True))
        return number

    async def close_account_intake(self, account: str) -> str:
        try:
            return await self.app.client.invoke_rpc(
                self.app.deps.account_flow.close_account_intake, config.account_flow_id(account))
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            return "not-open"

    async def stop_translation(self, translation_number: str) -> None:
        try:
            await self.app.client.stop_flow(
                translation_number, StopFlowOptions(StopType.CANCEL, "stopped by operator"))
        except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
            pass

    async def retry_translation(self, translation_number: str) -> str:
        """Starts a new run of a closed (failed, stopped) translation under the same number."""
        values = await self.app.client.get_attributes(translation_number, JOB_REQUEST)
        job = values.get(JOB_REQUEST)
        if job is None:
            raise LookupError(f"unknown translation {translation_number}")
        return await self.app.client.start_flow(
            self.app.deps.job_flow, translation_number, job,
            StartFlowOptions(id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                             request_id="retry-" + uuid4().hex)
            .with_attribute(JOB_STATUS, "translating").with_attribute(JOB_REQUEST, job))

    # ---- state
    async def account_status(self, account: str) -> dict:
        """waiting / running documents of one vendor account (zero when the account is shut down)."""
        flow_id = config.account_flow_id(account)
        try:
            info = await self.app.client.describe_flow(flow_id)
        except FlowNotFoundError:
            return {"account": account, "open": False, "waiting": 0, "running": 0}
        if info.status is not FlowStatus.RUNNING:
            return {"account": account, "open": False, "waiting": 0, "running": 0}
        values = await self.app.client.get_attributes(flow_id, STATE)
        state = values.get(STATE)
        return {"account": account, "open": True, "intake_closed": bool(state and state.closed),
                "waiting": state.waiting if state else 0, "running": state.running if state else 0}

    async def accounts_status(self) -> list[dict]:
        return [await self.account_status(a) for a in config.account_names()]

    async def translation_status(self, translation_number: str) -> dict:
        try:
            info = await self.app.client.describe_flow(translation_number)
        except FlowNotFoundError:
            return {"translation_number": translation_number, "found": False}
        values = await self.app.client.get_attributes(translation_number, JOB_STATUS, JOB_VENDOR_ID)
        return {"translation_number": translation_number, "found": True, "run_status": info.status.value,
                "status": values.get(JOB_STATUS, ""), "vendor_job_id": values.get(JOB_VENDOR_ID, "")}

    async def submission_status(self, submission_number: str) -> dict:
        try:
            info = await self.app.client.describe_flow(submission_number)
        except FlowNotFoundError:
            return {"submission_number": submission_number, "found": False}
        return {"submission_number": submission_number, "found": True,
                "accepted_by_account": info.status is FlowStatus.COMPLETED,
                "translation_number": config.translation_number(submission_number)}


async def _serve() -> None:
    controller = await TranslationController.start()
    print("worker running", flush=True)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    await stop.wait()
    await controller.close()


async def _command(args: argparse.Namespace) -> object:
    controller = await TranslationController.start(run_worker=False)
    try:
        c = args.command
        if c == "submit":
            return {"submission_number": await controller.submit_document(args.customer, args.document, args.language)}
        if c == "accounts":
            return await controller.accounts_status()
        if c == "account":
            return await controller.account_status(args.name)
        if c == "close-account":
            return {"result": await controller.close_account_intake(args.name)}
        if c == "translation":
            return await controller.translation_status(args.number)
        if c == "submission":
            return await controller.submission_status(args.number)
        if c == "stop":
            await controller.stop_translation(args.number)
            return {"stopped": args.number}
        if c == "retry":
            return {"run_id": await controller.retry_translation(args.number)}
        raise SystemExit(f"unknown command {c}")
    finally:
        await controller.close()


def main() -> None:
    p = argparse.ArgumentParser(prog="translation-controller")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("serve")
    s = sub.add_parser("submit"); s.add_argument("customer"); s.add_argument("document"); s.add_argument("language")
    sub.add_parser("accounts")
    for name in ("account", "close-account"):
        sub.add_parser(name).add_argument("name")
    for name in ("translation", "submission", "stop", "retry"):
        sub.add_parser(name).add_argument("number")
    args = p.parse_args()
    if args.command == "serve":
        asyncio.run(_serve())
    else:
        print(json.dumps(asyncio.run(_command(args)), default=dataclasses.asdict, indent=2))


if __name__ == "__main__":
    main()
