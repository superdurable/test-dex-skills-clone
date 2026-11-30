/** A fake warehouse system: one change per caller-chosen reference, with fixed results. */

export type WarehouseOperation =
  | "write-dispatch-note"
  | "remove-source-units"
  | "write-arrival-note"
  | "add-destination-units";

export class FakeWarehouseService {
  private readonly appliedReferences = new Set<string>();
  private readonly undoneReferences = new Set<string>();

  /** Returns whether the warehouse holds at least the quantity of the product. */
  public hasUnits(_warehouse: string, _product: string, _quantity: number): boolean {
    return true;
  }

  /** Applies an operation once per reference. */
  public applyOperation(operation: WarehouseOperation, reference: string): void {
    if (this.appliedReferences.has(reference)) {
      return;
    }
    this.appliedReferences.add(reference);
    console.log(`warehouse applied ${operation} (${reference})`);
  }

  /** Undoes an operation once per undo reference; does nothing if the operation was never applied. */
  public undoOperation(operation: WarehouseOperation, appliedReference: string, undoReference: string): void {
    if (!this.appliedReferences.has(appliedReference) || this.undoneReferences.has(undoReference)) {
      return;
    }
    this.undoneReferences.add(undoReference);
    console.log(`warehouse undid ${operation} (${undoReference})`);
  }
}
