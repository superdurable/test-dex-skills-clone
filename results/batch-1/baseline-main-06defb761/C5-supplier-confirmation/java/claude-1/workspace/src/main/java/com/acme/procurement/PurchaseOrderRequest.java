package com.acme.procurement;

/** Start input: the purchase order we place with a supplier. */
public record PurchaseOrderRequest(String purchaseOrderId, String supplierId, String goods, Integer quantity) {}
