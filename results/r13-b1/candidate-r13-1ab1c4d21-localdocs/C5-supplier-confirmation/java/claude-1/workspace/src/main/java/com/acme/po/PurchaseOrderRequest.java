package com.acme.po;

/** Start input: the purchase order number is also the Flow ID. */
public record PurchaseOrderRequest(String purchaseOrderNumber) {
    public PurchaseOrderRequest() {
        this(null);
    }
}
