package com.acme.purchasing;

/** The external fulfilment service. The idempotency key is stable across retries. */
@FunctionalInterface
public interface FulfilmentService {
    FulfilmentHandoff handOff(String poNumber, String supplierId, String idempotencyKey);

    record FulfilmentHandoff(String status, String reference) {
    }
}
