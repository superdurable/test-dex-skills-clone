package warehouse;

public record TransferRequest(
        String sourceWarehouse, String destinationWarehouse, String product, int quantity, String note) {

    public TransferRequest {
        requireText(sourceWarehouse, "sourceWarehouse");
        requireText(destinationWarehouse, "destinationWarehouse");
        requireText(product, "product");
        if (sourceWarehouse.equals(destinationWarehouse)) {
            throw new IllegalArgumentException("Source and destination warehouses must differ");
        }
        if (quantity <= 0) {
            throw new IllegalArgumentException("Quantity must be a positive integer");
        }
    }

    private static void requireText(String value, String field) {
        if (value == null || value.isBlank()) {
            throw new IllegalArgumentException(field + " is required");
        }
    }
}
