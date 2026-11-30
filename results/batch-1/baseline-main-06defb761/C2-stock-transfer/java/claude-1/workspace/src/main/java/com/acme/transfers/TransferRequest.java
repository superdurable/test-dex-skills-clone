package com.acme.transfers;

/** Input of one transfer. {@code note} is optional (may be null). */
public record TransferRequest(
        String transferId,
        String productId,
        String sourceWarehouse,
        String destinationWarehouse,
        int quantity,
        String note) {
}
