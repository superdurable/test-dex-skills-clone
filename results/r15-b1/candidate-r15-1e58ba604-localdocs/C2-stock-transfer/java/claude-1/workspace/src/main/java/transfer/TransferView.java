package transfer;

/** What staff see. status: IN_PROGRESS, COMPLETED, REFUSED, FAILED. */
public record TransferView(String transferId, String status, String stage, String detail) {
}
