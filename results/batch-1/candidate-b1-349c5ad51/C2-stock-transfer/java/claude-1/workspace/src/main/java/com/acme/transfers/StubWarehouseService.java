package com.acme.transfers;

/** Stand-in for the warehouse system: fixed results, no real calls. */
public final class StubWarehouseService implements WarehouseService {
    public static final int FIXED_STOCK = 100;

    @Override
    public int getStock(String warehouseId, String productId) {
        return FIXED_STOCK;
    }

    @Override
    public void writeLedgerNote(String reference, String warehouseId, String text) {
    }

    @Override
    public RemoveResult removeStock(String reference, String warehouseId, String productId, int quantity) {
        return RemoveResult.REMOVED;
    }

    @Override
    public void addStock(String reference, String warehouseId, String productId, int quantity) {
    }

    @Override
    public void reverseLedgerNote(String reference, String originalReference, String warehouseId) {
    }

    @Override
    public void reverseRemoveStock(String reference, String originalReference, String warehouseId) {
    }

    @Override
    public void reverseAddStock(String reference, String originalReference, String warehouseId) {
    }
}
