package warehouse;

public record Transfer(String product, String source, String destination, long quantity, String note) {
    public void validate() {
        if (product == null || product.isBlank() || source == null || source.isBlank()
                || destination == null || destination.isBlank() || source.equals(destination) || quantity <= 0)
            throw new IllegalArgumentException("Supply a product, distinct warehouses and a positive quantity");
    }
}
