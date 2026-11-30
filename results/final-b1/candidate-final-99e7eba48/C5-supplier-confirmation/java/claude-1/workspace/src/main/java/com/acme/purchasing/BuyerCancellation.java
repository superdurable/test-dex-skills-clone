package com.acme.purchasing;

/** A buyer's short reason for cancelling a purchase order that is still waiting. */
public record BuyerCancellation(String reason) {
}
