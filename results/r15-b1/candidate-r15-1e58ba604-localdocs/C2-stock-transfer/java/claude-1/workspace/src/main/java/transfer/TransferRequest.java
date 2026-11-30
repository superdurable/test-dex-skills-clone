package transfer;

/** Input of a transfer. note may be null. */
public record TransferRequest(String transferId, String product, String source,
                              String destination, Integer quantity, String note) {
}
