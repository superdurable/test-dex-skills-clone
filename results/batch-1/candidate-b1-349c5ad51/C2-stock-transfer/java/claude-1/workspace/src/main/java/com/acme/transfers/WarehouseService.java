package com.acme.transfers;

/**
 * The external warehouse system. Every mutating operation takes a caller-chosen reference; the
 * warehouse treats repeated calls with the same reference as one operation. A reversal names the
 * reference of the operation it undoes and is a no-op when that operation was never applied.
 * Any method may throw {@link WarehouseUnavailableException}; the outcome is then unknown.
 */
public interface WarehouseService {

    enum RemoveResult { REMOVED, INSUFFICIENT_STOCK }

    int getStock(String warehouseId, String productId);

    void writeLedgerNote(String reference, String warehouseId, String text);

    RemoveResult removeStock(String reference, String warehouseId, String productId, int quantity);

    void addStock(String reference, String warehouseId, String productId, int quantity);

    void reverseLedgerNote(String reference, String originalReference, String warehouseId);

    void reverseRemoveStock(String reference, String originalReference, String warehouseId);

    void reverseAddStock(String reference, String originalReference, String warehouseId);

    class WarehouseUnavailableException extends RuntimeException {
        public WarehouseUnavailableException(String message) {
            super(message);
        }
    }
}
