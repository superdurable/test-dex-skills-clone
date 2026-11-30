package com.agency.visa;

/** Consulate portal boundary. Calls must be idempotent per reference. */
public interface ConsulatePortal {
    /** Repeats with the same reference are one submission and return the same case number. Throws when refused. */
    String submit(String reference, VisaApplicationFlow.ApplicationRequest application);

    /** One of: received, in review, approved, refused. */
    String lookupStatus(String caseNumber);

    /** Withdraws the case filed under the reference. Repeats and unknown references are harmless. */
    void withdraw(String reference);
}
