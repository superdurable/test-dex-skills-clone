package agency.visa;

/** Security check polling state passed from poll to poll. */
public record CheckInput(String caseNumber, int round, long deadlineEpochMs) {}
