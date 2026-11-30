package example;

/** Stand-ins: replace with idempotent, bounded service calls when integrating. */
public final class FixedServices {
    private FixedServices() { }
    public static String handToFulfilment(String orderId, String idempotencyKey) { return "accepted"; }
    public static String close(String orderId, String idempotencyKey) { return "closed"; }
}
