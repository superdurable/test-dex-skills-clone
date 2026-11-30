package com.warehouse.transfer;

/** Stand-in for the real warehouse system: fixed results, no state, never unavailable. */
public final class FixedWarehouseSystem implements WarehouseSystem {
    public static final int FIXED_STOCK = 100;

    @Override
    public int getStock(String warehouse, String productId) {
        return FIXED_STOCK;
    }

    @Override
    public void writeLedgerNote(String warehouse, String reference, String text) {
    }

    @Override
    public RemoveResult removeUnits(String warehouse, String productId, int quantity, String reference) {
        return quantity <= FIXED_STOCK ? RemoveResult.APPLIED : RemoveResult.INSUFFICIENT_STOCK;
    }

    @Override
    public void addUnits(String warehouse, String productId, int quantity, String reference) {
    }

    @Override
    public void reverseOperation(String warehouse, String originalReference, String reversalReference) {
    }
}
