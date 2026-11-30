package com.agency.visa;

import com.agency.visa.VisaApplicationFlow.VisaApplicationRequest;

import java.time.Duration;

/** Stand-in portal that returns fixed results and calls nothing. */
public class FixedConsulatePortal implements ConsulatePortal {
    @Override
    public String submitApplication(String reference, VisaApplicationRequest request, Duration timeout) {
        return "CASE-1001";
    }

    @Override
    public CheckStatus lookupCheckStatus(String caseNumber, Duration timeout) {
        return CheckStatus.APPROVED;
    }

    @Override
    public void withdrawCase(String reference, Duration timeout) {
    }
}
