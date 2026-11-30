package com.acme.transfers;

/**
 * What staff see. {@code status} is one of IN_PROGRESS, COMPLETED, REFUSED, FAILED.
 * {@code detail} says which stage is running or why the transfer ended.
 */
public record TransferStatusView(String transferId, String status, String detail) {
    public static final String IN_PROGRESS = "IN_PROGRESS";
    public static final String COMPLETED = "COMPLETED";
    public static final String REFUSED = "REFUSED";
    public static final String FAILED = "FAILED";
}
