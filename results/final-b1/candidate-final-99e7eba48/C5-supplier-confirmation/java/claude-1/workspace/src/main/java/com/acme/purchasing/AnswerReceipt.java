package com.acme.purchasing;

/**
 * Result of an answer or cancel call. {@code accepted} is false when the outcome was already
 * decided; {@code outcome} is then the final outcome, which the late call did not change.
 */
public record AnswerReceipt(boolean accepted, String outcome) {
}
