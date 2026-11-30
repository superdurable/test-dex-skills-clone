package com.warehouse.transfer;

/**
 * The external warehouse system. Every mutating operation takes a caller-chosen reference; repeated
 * calls with the same reference are one operation. Any call may throw
 * {@link WarehouseUnavailableException}, possibly after the change was applied.
 */
public interface WarehouseSystem {

    enum RemoveResult { APPLIED, INSUFFICIENT_STOCK }

    int getStock(String warehouse, String productId);

    void writeLedgerNote(String warehouse, String reference, String text);

    /** Removes units; refuses (changing nothing) when the warehouse holds fewer than {@code quantity}. */
    RemoveResult removeUnits(String warehouse, String productId, int quantity, String reference);

    void addUnits(String warehouse, String productId, int quantity, String reference);

    /**
     * Undoes the operation that was (or may have been) issued with {@code originalReference}. If that
     * operation was never applied this changes nothing and the original can no longer be applied later.
     * Repeated calls with the same {@code reversalReference} are one reversal.
     */
    void reverseOperation(String warehouse, String originalReference, String reversalReference);
}
