/**
 * Warehouse system boundary. Every mutating operation takes a caller-chosen
 * `reference`; the warehouse treats repeated calls with the same reference as
 * one operation, so a retry after a timeout is never applied twice.
 */
export interface WarehouseApi {
  getStock(warehouseId: string, productId: string): Promise<number>;
  writeLedgerNote(warehouseId: string, reference: string, note: string): Promise<void>;
  reverseLedgerNote(warehouseId: string, reference: string, originalReference: string): Promise<void>;
  removeUnits(warehouseId: string, productId: string, quantity: number, reference: string): Promise<void>;
  addUnits(warehouseId: string, productId: string, quantity: number, reference: string): Promise<void>;
}

/** Stub with fixed results; replace with the real client. Never calls a service. */
export const stubWarehouseApi: WarehouseApi = {
  getStock: async () => 100,
  writeLedgerNote: async () => {},
  reverseLedgerNote: async () => {},
  removeUnits: async () => {},
  addUnits: async () => {},
};
