package warehouse;

/** Fixed-result stand-in; no external services are contacted. */
public class Warehouse {
    public long available(String warehouse, String product) { return 100; }
    public void dispatch(TransferRequest t, String reference) {}
    public void remove(TransferRequest t, String reference) {}
    public void arrival(TransferRequest t, String reference) {}
    public void add(TransferRequest t, String reference) {}
    public void undoDispatch(TransferRequest t, String reference) {}
    public void undoRemove(TransferRequest t, String reference) {}
    public void undoArrival(TransferRequest t, String reference) {}
    public void undoAdd(TransferRequest t, String reference) {}
}
