package example.visafiling;

/** The consulate's answer to a security check status lookup. */
public enum SecurityCheckStatus {
    RECEIVED("received"),
    IN_REVIEW("in review"),
    APPROVED("approved"),
    REFUSED("refused");

    private final String label;

    SecurityCheckStatus(final String label) {
        this.label = label;
    }

    public String label() {
        return label;
    }
}
