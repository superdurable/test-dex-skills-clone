package com.acme.transfer;

/** Step input: the request plus the stage the receiving Step performs (0 = stock check, 1..4 = the four stages). */
public record TransferStage(TransferRequest request, int stage) {}
