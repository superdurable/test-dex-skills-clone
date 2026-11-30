package visa;
/** Fixed stand-ins for portal and notification services. */
public final class Services {
    private Services() {}
    public static String submit(VisaFlow.Application a, String reference) { return "case-" + reference; }
    public static String lookup(String caseNumber) { return "approved"; }
    public static void withdraw(String reference, String caseNumber) { }
    public static void notifyStaff(String reference, String message) { }
    public static void notifyTraveler(String reference, String message) { }
}
