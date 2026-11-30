package example.visafiling;

/** One observed change of the security check status, as shown on the application screen. */
public record CheckStatusChange(String caseNumber, SecurityCheckStatus status) {
}
