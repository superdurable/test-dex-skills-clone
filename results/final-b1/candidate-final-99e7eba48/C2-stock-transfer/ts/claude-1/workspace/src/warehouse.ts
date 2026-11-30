/**
 * Warehouse system boundary. Every operation takes a caller-chosen `reference`;
 * repeating a reference is one operation. A reversal names the reference of the
 * operation it undoes; reversing an operation that was never applied is a no-op
 * (and keeps it from being applied later).
 */
export interface WarehouseOperation {
  readonly reference: string;
  readonly warehouseId: string;
}

export interface WarehouseSystem {
  getStock(warehouseId: string, productId: string): Promise<number>;
  writeLedgerNote(op: WarehouseOperation, text: string): Promise<void>;
  removeUnits(op: WarehouseOperation, productId: string, quantity: number): Promise<void>;
  addUnits(op: WarehouseOperation, productId: string, quantity: number): Promise<void>;
  /** Undo the operation `undoes`; `op.reference` identifies the reversal itself. */
  reverseLedgerNote(op: WarehouseOperation, undoes: string): Promise<void>;
  reverseRemoveUnits(op: WarehouseOperation, undoes: string): Promise<void>;
  reverseAddUnits(op: WarehouseOperation, undoes: string): Promise<void>;
}

/** Stand-in for the real service: fixed results, no network. */
export const fakeWarehouseSystem: WarehouseSystem = {
  getStock: async () => 100,
  writeLedgerNote: async () => {},
  removeUnits: async () => {},
  addUnits: async () => {},
  reverseLedgerNote: async () => {},
  reverseRemoveUnits: async () => {},
  reverseAddUnits: async () => {},
};
