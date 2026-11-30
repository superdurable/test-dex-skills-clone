// External warehouse system. Every operation takes a caller-chosen `reference`; the real system
// treats repeated calls with the same reference as one operation, so the process may repeat any call
// (retry, timeout after apply) without applying a change twice. Reversals use their own reference.
// This module is a stand-in that returns fixed results and calls no real service. It throws when the
// real system would be unavailable.

export interface StockRef {
  readonly warehouseId: string;
  readonly productId: string;
  readonly quantity: number;
}

export type LedgerNoteKind = "dispatch" | "arrival" | "dispatch-reversal" | "arrival-reversal";

export interface LedgerNote {
  readonly transferId: string;
  readonly kind: LedgerNoteKind;
  readonly warehouseId: string;
  readonly productId: string;
  readonly quantity: number;
  readonly text?: string;
}

export type UnitsOutcome = "applied" | "insufficient-stock";

export interface WarehouseService {
  getStockLevel(warehouseId: string, productId: string, signal?: AbortSignal): Promise<number>;
  writeLedgerNote(reference: string, note: LedgerNote, signal?: AbortSignal): Promise<void>;
  removeUnits(reference: string, stock: StockRef, signal?: AbortSignal): Promise<UnitsOutcome>;
  addUnits(reference: string, stock: StockRef, signal?: AbortSignal): Promise<UnitsOutcome>;
}

/** Fixed-result stand-in: plenty of stock everywhere, every change applies. */
export const fixedWarehouseService: WarehouseService = {
  async getStockLevel() {
    return 100;
  },
  async writeLedgerNote() {},
  async removeUnits() {
    return "applied";
  },
  async addUnits() {
    return "applied";
  },
};
