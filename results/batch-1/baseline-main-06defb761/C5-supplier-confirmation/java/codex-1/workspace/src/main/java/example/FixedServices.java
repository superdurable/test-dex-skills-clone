package example;

/** Placeholders for the external service boundaries. */
public final class FixedServices {
    private FixedServices() {}
    public static String fulfil(String orderId, String idempotencyKey) { return "accepted"; }
    public static String close(String orderId, String idempotencyKey) { return "closed"; }
}
