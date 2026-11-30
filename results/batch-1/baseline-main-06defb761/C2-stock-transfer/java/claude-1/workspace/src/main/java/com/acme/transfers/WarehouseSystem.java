package com.acme.transfers;

/**
 * The external warehouse system. Every operation takes a caller-chosen reference; repeated calls
 * with the same reference are one operation. Any method may throw when the system is unavailable
 * or times out (the change may or may not have been applied).
 */
public interface WarehouseSystem {

    int getAvailableUnits(String warehouse, String productId);

    void writeLedgerNote(String warehouse, String reference, String text);

    StockResult removeUnits(String warehouse, String productId, int quantity, String reference);

    void addUnits(String warehouse, String productId, int quantity, String reference);

    /**
     * Undoes the operation that was applied under {@code originalReference}. Does nothing if that
     * operation was never applied. Repeating the same {@code reversalReference} is one reversal.
     */
    void reverseOperation(String originalReference, String reversalReference);
}
