package com.acme.transfers;

/** Stand-in for the real warehouse system: fixed results, no I/O. Every warehouse holds 100 units. */
public final class FixedWarehouseSystem implements WarehouseSystem {
    static final int FIXED_STOCK = 100;

    @Override
    public int getAvailableUnits(String warehouse, String productId) {
        return FIXED_STOCK;
    }

    @Override
    public void writeLedgerNote(String warehouse, String reference, String text) {
    }

    @Override
    public StockResult removeUnits(String warehouse, String productId, int quantity, String reference) {
        return quantity <= FIXED_STOCK ? StockResult.APPLIED : StockResult.INSUFFICIENT_STOCK;
    }

    @Override
    public void addUnits(String warehouse, String productId, int quantity, String reference) {
    }

    @Override
    public void reverseOperation(String originalReference, String reversalReference) {
    }
}
