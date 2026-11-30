package com.warehouse.transfer;

/** The warehouse system is down or timed out. The outcome of the call is unknown; retry with the same reference. */
public class WarehouseUnavailableException extends RuntimeException {
    public WarehouseUnavailableException(String message) {
        super(message);
    }
}
