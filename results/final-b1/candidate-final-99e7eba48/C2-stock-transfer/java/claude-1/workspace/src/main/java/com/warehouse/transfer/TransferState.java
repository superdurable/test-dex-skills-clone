package com.warehouse.transfer;

/** What staff see: IN_PROGRESS, COMPLETED, REFUSED or FAILED, plus a human-readable detail. */
public record TransferState(String transferId, String status, String detail) {
}
