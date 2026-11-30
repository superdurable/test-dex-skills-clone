package com.acme.procurement;

/** Final result of a purchase order. Once present it never changes. */
public record PurchaseOrderOutcome(String purchaseOrderId, Status status, String note) {
    public enum Status { CONFIRMED, DECLINED, CANCELLED }
}
