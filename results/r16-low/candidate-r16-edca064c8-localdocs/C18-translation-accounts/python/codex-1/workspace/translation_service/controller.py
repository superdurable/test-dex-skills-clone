import argparse
import asyncio
import json
import os
from dataclasses import asdict, is_dataclass

from dex import DexServiceError

from .app import open_application, serve_worker
from .models import ACCOUNTS


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description="Run and operate the Dex translation service.")
    cli.add_argument("--dex-address", default=os.getenv("DEX_ADDRESS", "127.0.0.1:8801"))
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Start the Worker and initialize all accounts")

    submit = commands.add_parser("submit", help="Submit a document and get its submission number")
    submit.add_argument("customer_id")
    submit.add_argument("document_name")
    submit.add_argument("target_language")

    accounts = commands.add_parser("accounts", help="Read counts for one or all accounts")
    accounts.add_argument("account", nargs="?", choices=ACCOUNTS)
    close = commands.add_parser("close", help="Close intake and let existing translations finish")
    close.add_argument("account", choices=ACCOUNTS)

    submission = commands.add_parser("submission", help="Look up a submission")
    submission.add_argument("submission_number")
    for command, help_text in (
        ("translation", "Look up a translation job"),
        ("stop", "Request a translation stop"),
        ("retry", "Submit a failed or stopped translation for another attempt"),
    ):
        operation = commands.add_parser(command, help=help_text)
        operation.add_argument("translation_number")
    return cli


async def run(args: argparse.Namespace):
    vendor_url = os.getenv("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker":
        if not vendor_url:
            raise ValueError("Set DEX_TEST_SERVICES_URL to the provided service base URL")
        await serve_worker(args.dex_address, vendor_url)
        return None

    async with open_application(args.dex_address, vendor_url) as (app, _):
        async with asyncio.timeout(30):
            match args.command:
                case "submit":
                    return await app.submit(args.customer_id, args.document_name, args.target_language)
                case "submission":
                    return await app.submission_status(args.submission_number)
                case "accounts":
                    if args.account:
                        return await app.account_status(args.account)
                    return await asyncio.gather(*(app.account_status(account) for account in ACCOUNTS))
                case "close":
                    return await app.close_intake(args.account)
                case "translation":
                    return await app.translation_status(args.translation_number)
                case "stop":
                    return {"status": await app.stop_translation(args.translation_number)}
                case "retry":
                    return {"delivery_id": await app.retry_translation(args.translation_number)}
    raise AssertionError(f"Unexpected command {args.command}")


def serialize(value):
    if is_dataclass(value):
        return asdict(value)
    raise TypeError(f"Cannot serialize {type(value).__name__}")


def main() -> None:
    cli = parser()
    args = cli.parse_args()
    try:
        result = asyncio.run(run(args))
    except (DexServiceError, ValueError, TimeoutError) as error:
        cli.exit(1, f"translations: {str(error) or type(error).__name__}\n")
    if result is not None:
        print(json.dumps(result, default=serialize))


if __name__ == "__main__":
    main()
