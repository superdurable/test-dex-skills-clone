package com.acme.po;

/** Start input of a purchase order. */
public class PurchaseOrderRequest {
    public String purchaseOrderNumber;
    public PurchaseOrderRequest() {}
    public PurchaseOrderRequest(String purchaseOrderNumber) { this.purchaseOrderNumber = purchaseOrderNumber; }
}
