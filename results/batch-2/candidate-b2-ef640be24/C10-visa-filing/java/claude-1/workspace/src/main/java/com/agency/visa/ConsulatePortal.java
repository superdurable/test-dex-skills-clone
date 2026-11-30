package com.agency.visa;

import com.agency.visa.VisaApplicationFlow.VisaApplicationRequest;

import java.time.Duration;

/** The consulate portal. Replaced here by {@link FixedConsulatePortal}. */
public interface ConsulatePortal {
    /**
     * Submits the application. The portal treats repeats with the same reference as one
     * submission, so retries are safe. Returns the case number; throws when the portal refuses.
     */
    String submitApplication(String reference, VisaApplicationRequest request, Duration timeout);

    /** Returns the security check status for the case: received, in review, approved or refused. */
    CheckStatus lookupCheckStatus(String caseNumber, Duration timeout);

    /** Withdraws the case submitted under the reference. Safe to repeat. */
    void withdrawCase(String reference, Duration timeout);
}
