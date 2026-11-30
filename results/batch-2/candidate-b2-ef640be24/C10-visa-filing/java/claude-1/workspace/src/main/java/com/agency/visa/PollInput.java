package com.agency.visa;

/** Input of one security-check poll round: the case and the last status already recorded. */
public record PollInput(String caseNumber, CheckStatus lastReported) {
}
