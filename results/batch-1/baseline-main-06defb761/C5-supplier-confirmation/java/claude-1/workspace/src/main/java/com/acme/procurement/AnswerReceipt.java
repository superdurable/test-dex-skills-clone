package com.acme.procurement;

/**
 * Result of submitting an answer. {@code accepted=false} means the purchase order was already
 * decided and the answer was ignored. {@code accepted=true} means it was queued; when it races
 * with another answer or the deadline, the outcome read decides what counted.
 */
public record AnswerReceipt(boolean accepted, String decidedStatus) {}
