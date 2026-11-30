package warehouse;

/** Replace these fixed-result functions with bounded, durable warehouse calls. */
public interface Warehouse {
    long available(Transfer transfer);
    void apply(int stage, Transfer transfer, String reference);
    void reverse(int stage, Transfer transfer, String reference);

    final class Fixed implements Warehouse {
        public long available(Transfer transfer) { return 100; }
        public void apply(int stage, Transfer transfer, String reference) { /* fixed success */ }
        public void reverse(int stage, Transfer transfer, String reference) { /* fixed success */ }
    }
}
