package com.agency.visa;

/** Stand-ins for the external services. They return fixed results and call nothing. */
public final class FixedServices {
    private FixedServices() {}

    public static ConsulatePortal portal() {
        return new ConsulatePortal() {
            @Override
            public String submit(String reference, VisaApplicationFlow.ApplicationRequest application) {
                return "CASE-" + reference;
            }

            @Override
            public String lookupStatus(String caseNumber) {
                return "approved";
            }

            @Override
            public void withdraw(String reference) {}
        };
    }

    public static Notifier notifier() {
        return new Notifier() {
            @Override
            public void notifyStaff(String key, String message) {}

            @Override
            public void notifyTraveler(String key, VisaApplicationFlow.Traveler traveler, String message) {}
        };
    }
}
