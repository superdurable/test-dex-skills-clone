"""The four stages of a transfer and their reversals, as idempotent operations.

Each operation's reference is derived from the transfer ID and the stage, so a
retry, a replay, or a reversal retry repeats the same operation, never a new one.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from .warehouse_system import WarehouseSystem

if TYPE_CHECKING:
    from .transfer_flow import Transfer


# Stage names double as the "last completed stage" marker.
ACCEPTED = "ACCEPTED"  # nothing external happened yet
CHECKED = "CHECKED"  # stock verified; still nothing changed
DISPATCH_NOTE = "DISPATCH_NOTE"
SOURCE_REMOVED = "SOURCE_REMOVED"
ARRIVAL_NOTE = "ARRIVAL_NOTE"
DESTINATION_ADDED = "DESTINATION_ADDED"

FORWARD_STAGES = (DISPATCH_NOTE, SOURCE_REMOVED, ARRIVAL_NOTE, DESTINATION_ADDED)


def reference(transfer: Transfer, stage: str, reverse: bool = False) -> str:
    return f"transfer:{transfer.transfer_id}:{stage}" + (":reverse" if reverse else "")


def _note_text(kind: str, t: Transfer) -> str:
    text = f"{kind} {t.quantity} x {t.product}: {t.source_warehouse} -> {t.destination_warehouse}"
    return f"{text} ({t.note})" if t.note else text


def apply_stage(ws: WarehouseSystem, t: Transfer, stage: str) -> None:
    ref = reference(t, stage)
    if stage == DISPATCH_NOTE:
        ws.write_ledger_note(t.source_warehouse, ref, _note_text("Dispatch", t))
    elif stage == SOURCE_REMOVED:
        ws.adjust_stock(t.source_warehouse, t.product, -t.quantity, ref)
    elif stage == ARRIVAL_NOTE:
        ws.write_ledger_note(t.destination_warehouse, ref, _note_text("Arrival", t))
    elif stage == DESTINATION_ADDED:
        ws.adjust_stock(t.destination_warehouse, t.product, t.quantity, ref)
    else:
        raise ValueError(f"unknown stage {stage}")


def reverse_stage(ws: WarehouseSystem, t: Transfer, stage: str) -> None:
    ref = reference(t, stage, reverse=True)
    if stage == DISPATCH_NOTE:
        ws.void_ledger_note(t.source_warehouse, ref, reference(t, stage))
    elif stage == SOURCE_REMOVED:
        ws.adjust_stock(t.source_warehouse, t.product, t.quantity, ref)
    elif stage == ARRIVAL_NOTE:
        ws.void_ledger_note(t.destination_warehouse, ref, reference(t, stage))
    elif stage == DESTINATION_ADDED:
        ws.adjust_stock(t.destination_warehouse, t.product, -t.quantity, ref)
    else:
        raise ValueError(f"unknown stage {stage}")


def next_stage_after(last_completed: str) -> str | None:
    """The stage that was running when the transfer gave up, if any."""
    if last_completed == CHECKED:
        return FORWARD_STAGES[0]
    if last_completed in FORWARD_STAGES:
        index = FORWARD_STAGES.index(last_completed) + 1
        return FORWARD_STAGES[index] if index < len(FORWARD_STAGES) else None
    return None  # ACCEPTED or unknown: no stage was attempted


def reverse_transfer(ws: WarehouseSystem, t: Transfer, last_completed: str) -> None:
    """Undo every stage done, newest first. Safe to repeat any number of times.

    The stage that was running when the transfer gave up may or may not have
    been applied (the system can time out after applying). Its forward
    operation is repeated first: the shared reference makes that a no-op if it
    was applied and applies it now if it was not. Either way the reversal that
    follows is then exactly right.
    """
    stages: list[str] = []
    if last_completed in FORWARD_STAGES:
        stages = list(FORWARD_STAGES[: FORWARD_STAGES.index(last_completed) + 1])
    attempted = next_stage_after(last_completed)
    if attempted is not None:
        apply_stage(ws, t, attempted)
        stages.append(attempted)
    for stage in reversed(stages):
        reverse_stage(ws, t, stage)
