package com.acme.procurement;

/** External fulfilment service. Must be idempotent on the key. */
public interface FulfilmentService {
    /** Hands a confirmed purchase order over and returns a fulfilment reference. */
    String handOff(PurchaseOrderRequest order, String idempotencyKey);

    /** Stub with a fixed result. */
    FulfilmentService FIXED = (order, key) -> "FULFILMENT-REF-1";
}
