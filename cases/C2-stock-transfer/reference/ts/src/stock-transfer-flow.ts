/** StockTransferFlow: move stock between warehouses in four stages, reversing them if a stage keeps failing. */

import {
  Attribute,
  ExecuteFailure,
  StepList,
  forceFail,
  goTo,
  gracefulComplete,
  stringCodec,
  type Context,
  type Flow,
  type PersistenceSchema,
  type Step,
  type StepDecision,
  type StepOptions,
} from "@superdurable/dex";

import type { FakeWarehouseService, WarehouseOperation } from "./warehouse-service.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface StockTransfer {
  readonly transferId: string;
  readonly product: string;
  readonly quantity: number;
  readonly sourceWarehouse: string;
  readonly destinationWarehouse: string;
  readonly note: string;
}

export const transferStatus = new Attribute("transfer-status", stringCodec);

/** Stable per run and per operation, so a retry never applies a change twice. */
function operationReference(context: Context, operation: WarehouseOperation): string {
  return `${context.flowId}-${operation}`;
}

function stageOptions(): StepOptions {
  return {
    executeRetry: { totalDurationMs: HOUR_MS },
    executeFailure: ExecuteFailure.proceedTo(ReverseTransfer, {
      executeRetry: { totalDurationMs: DAY_MS },
    }),
  };
}

// dex:group group-id:check group-label:"Check"
// dex:explanation text:"Refuse the transfer when the source warehouse lacks units."
class CheckSourceStock implements Step<StockTransfer> {
  public constructor(private readonly warehouse: FakeWarehouseService) {}

  public getStepType(): string {
    return "CheckSourceStock";
  }

  public execute(context: Context, transfer: StockTransfer): StepDecision {
    if (!this.warehouse.hasUnits(transfer.sourceWarehouse, transfer.product, transfer.quantity)) {
      transferStatus.set(context, "refused");
      return forceFail("the source warehouse does not have enough units");
    }
    transferStatus.set(context, "in-progress");
    return goTo(WriteDispatchNote, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Write the dispatch note in the source warehouse's ledger."
class WriteDispatchNote implements Step<StockTransfer> {
  public constructor(private readonly warehouse: FakeWarehouseService) {}

  public getStepType(): string {
    return "WriteDispatchNote";
  }

  public getStepOptions(): StepOptions {
    return stageOptions();
  }

  public execute(context: Context, transfer: StockTransfer): StepDecision {
    this.warehouse.applyOperation("write-dispatch-note", operationReference(context, "write-dispatch-note"));
    return goTo(RemoveSourceUnits, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Remove the units from the source warehouse."
class RemoveSourceUnits implements Step<StockTransfer> {
  public constructor(private readonly warehouse: FakeWarehouseService) {}

  public getStepType(): string {
    return "RemoveSourceUnits";
  }

  public getStepOptions(): StepOptions {
    return stageOptions();
  }

  public execute(context: Context, transfer: StockTransfer): StepDecision {
    this.warehouse.applyOperation("remove-source-units", operationReference(context, "remove-source-units"));
    return goTo(WriteArrivalNote, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Write the arrival note in the destination warehouse's ledger."
class WriteArrivalNote implements Step<StockTransfer> {
  public constructor(private readonly warehouse: FakeWarehouseService) {}

  public getStepType(): string {
    return "WriteArrivalNote";
  }

  public getStepOptions(): StepOptions {
    return stageOptions();
  }

  public execute(context: Context, transfer: StockTransfer): StepDecision {
    this.warehouse.applyOperation("write-arrival-note", operationReference(context, "write-arrival-note"));
    return goTo(AddDestinationUnits, transfer);
  }
}

// dex:group group-id:transfer group-label:"Transfer"
// dex:explanation text:"Add the units to the destination warehouse and complete the transfer."
class AddDestinationUnits implements Step<StockTransfer> {
  public constructor(private readonly warehouse: FakeWarehouseService) {}

  public getStepType(): string {
    return "AddDestinationUnits";
  }

  public getStepOptions(): StepOptions {
    return stageOptions();
  }

  public execute(context: Context, transfer: StockTransfer): StepDecision {
    this.warehouse.applyOperation("add-destination-units", operationReference(context, "add-destination-units"));
    transferStatus.set(context, "completed");
    return gracefulComplete(`moved ${transfer.quantity} ${transfer.product}`);
  }
}

// dex:group group-id:reversal group-label:"Reversal"
// dex:explanation text:"Undo every stage in reverse order, then fail the transfer."
class ReverseTransfer implements Step<StockTransfer> {
  public constructor(private readonly warehouse: FakeWarehouseService) {}

  public getStepType(): string {
    return "ReverseTransfer";
  }

  public getStepOptions(): StepOptions {
    return { executeRetry: { totalDurationMs: DAY_MS } };
  }

  public execute(context: Context, _transfer: StockTransfer): StepDecision {
    // Each undo does nothing when its stage was never applied.
    const stages: WarehouseOperation[] = [
      "add-destination-units",
      "write-arrival-note",
      "remove-source-units",
      "write-dispatch-note",
    ];
    for (const stage of stages) {
      this.warehouse.undoOperation(stage, operationReference(context, stage), `${context.flowId}-undo-${stage}`);
    }
    transferStatus.set(context, "failed");
    return forceFail("the transfer failed and every stage was reversed");
  }
}

export class StockTransferFlow implements Flow<StockTransfer> {
  private readonly checkSourceStock: CheckSourceStock;
  private readonly writeDispatchNote: WriteDispatchNote;
  private readonly removeSourceUnits: RemoveSourceUnits;
  private readonly writeArrivalNote: WriteArrivalNote;
  private readonly addDestinationUnits: AddDestinationUnits;
  private readonly reverseTransfer: ReverseTransfer;

  public constructor(warehouse: FakeWarehouseService) {
    this.checkSourceStock = new CheckSourceStock(warehouse);
    this.writeDispatchNote = new WriteDispatchNote(warehouse);
    this.removeSourceUnits = new RemoveSourceUnits(warehouse);
    this.writeArrivalNote = new WriteArrivalNote(warehouse);
    this.addDestinationUnits = new AddDestinationUnits(warehouse);
    this.reverseTransfer = new ReverseTransfer(warehouse);
  }

  public getFlowType(): string {
    return "StockTransferFlow";
  }

  public getSteps() {
    return StepList.startStep(this.checkSourceStock).otherSteps(
      this.writeDispatchNote,
      this.removeSourceUnits,
      this.writeArrivalNote,
      this.addDestinationUnits,
      this.reverseTransfer,
    );
  }

  public getPersistenceSchema(): PersistenceSchema {
    return { attributes: [transferStatus] };
  }
}
