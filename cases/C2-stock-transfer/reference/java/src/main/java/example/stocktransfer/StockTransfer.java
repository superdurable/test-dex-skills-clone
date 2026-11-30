package example.stocktransfer;

/** One stock transfer between two warehouses. */
public class StockTransfer {
    public String transferId;
    public String product;
    public int quantity;
    public String sourceWarehouse;
    public String destinationWarehouse;
    public String note = "";

    public StockTransfer() {
    }

    public StockTransfer(
            final String transferId,
            final String product,
            final int quantity,
            final String sourceWarehouse,
            final String destinationWarehouse,
            final String note) {
        this.transferId = transferId;
        this.product = product;
        this.quantity = quantity;
        this.sourceWarehouse = sourceWarehouse;
        this.destinationWarehouse = destinationWarehouse;
        this.note = note;
    }
}
