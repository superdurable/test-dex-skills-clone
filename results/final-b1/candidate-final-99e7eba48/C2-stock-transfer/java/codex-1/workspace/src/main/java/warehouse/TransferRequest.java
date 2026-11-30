package warehouse;

public record TransferRequest(String source, String destination, String product, long quantity, String note) {}
