package exam;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

public final class MarkingModel {
    private MarkingModel() {}

    public record Sheet(String sheetId, String candidateNumber) {}

    public record Job(String sessionNumber, String gradingNumber, Sheet sheet, String previousRunId) {
        static Job initial(String sessionNumber, Sheet sheet) {
            return new Job(sessionNumber, digest(sessionNumber + "/" + sheet.sheetId()), sheet, null);
        }

        Job regrade(String runId) {
            return new Job(sessionNumber, gradingNumber, sheet, runId);
        }

        String operation() {
            return previousRunId == null ? "initial" : "regrade-" + previousRunId;
        }

        String receiptKey() {
            return gradingNumber + "-" + operation();
        }
    }

    public record SessionStatus(
            String sessionNumber, boolean ended, long graded, int grading, int waiting, long failed) {}

    public enum AdmissionStatus { ACCEPTED, RETRY_LATER, SHEET_CONFLICT }

    public record Admission(AdmissionStatus status, String gradingNumber) {}

    static String sessionId(String number) {
        return "marking-" + number;
    }

    static String regradeQueueId(String number) {
        return "regrades-" + number;
    }

    static String gradingId(String number) {
        return "grading-" + number;
    }

    static String digest(String value) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256")
                    .digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
