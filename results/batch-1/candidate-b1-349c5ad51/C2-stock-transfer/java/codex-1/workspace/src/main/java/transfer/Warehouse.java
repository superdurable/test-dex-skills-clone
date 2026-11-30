package transfer;

/** Fixed-result stand-in. A production implementation must honor each reference durably. */
public interface Warehouse {
    long available(String warehouse, String product);
    void apply(TransferFlow.Request request, int stage, String reference);
    void undo(TransferFlow.Request request, int stage, String reference);

    final class Fixed implements Warehouse {
        public long available(String warehouse, String product) { return 100; }
        public void apply(TransferFlow.Request request, int stage, String reference) { }
        public void undo(TransferFlow.Request request, int stage, String reference) { }
    }
}
