package example;

final class FixedServices {
    private FixedServices() {}
    static boolean fulfil(String orderId, PurchaseOrderFlow.Order order) { return true; }
    static boolean close(String orderId, PurchaseOrderFlow.Order order) { return true; }
}
