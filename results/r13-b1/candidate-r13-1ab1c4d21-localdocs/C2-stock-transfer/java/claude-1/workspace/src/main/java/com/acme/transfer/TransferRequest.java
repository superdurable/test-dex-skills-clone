package com.acme.transfer;

/** Business request for one transfer. */
public record TransferRequest(String transferId, String source, String destination,
                              String product, int quantity, String note) {}
