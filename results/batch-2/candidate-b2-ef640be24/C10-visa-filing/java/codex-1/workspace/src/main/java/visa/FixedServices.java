package visa;

/** Fixed responses only; no network calls. Replace with idempotent integrations. */
final class FixedServices {
    static String submit(String reference, VisaApplication.Application application) { return "case-" + reference; }
    static String lookup(String caseNumber) { return "approved"; }
    static void notifyStaff(String key) { }
    static void notifyTraveler(String key) { }
    static void withdraw(String reference, String caseNumber) { }
}
