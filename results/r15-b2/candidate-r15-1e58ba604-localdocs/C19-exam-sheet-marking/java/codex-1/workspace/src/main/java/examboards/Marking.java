package examboards;

import java.nio.charset.StandardCharsets;
import java.util.UUID;

public final class Marking {
    private Marking() {}

    public record Sheet(String sheetId, String candidateNumber) {}

    public record Job(String sessionNumber, String gradingNumber, Sheet sheet,
                      String operationId, String previousRunId) {
        public boolean regrade() {
            return previousRunId != null;
        }
    }

    public record Progress(String sessionNumber, boolean ended, long graded,
                           int beingGraded, int waiting, long failed) {}

    public enum AdmissionStatus { ACCEPTED, FULL, ENDED, ALREADY_QUEUED, REQUEST_CONFLICT }

    public record Admission(AdmissionStatus status, String gradingNumber) {
        static Admission of(AdmissionStatus status, Job job) {
            return new Admission(status, job.gradingNumber());
        }
    }

    static String sessionId(String number) {
        return "marking-" + key(number);
    }

    static String regradeQueueId(String sessionNumber) {
        return "regrades-" + key(sessionNumber);
    }

    static String gradingId(String number) {
        return "grading-" + number;
    }

    static String key(String... parts) {
        return UUID.nameUUIDFromBytes(String.join("\u0000", parts)
                .getBytes(StandardCharsets.UTF_8)).toString();
    }
}
