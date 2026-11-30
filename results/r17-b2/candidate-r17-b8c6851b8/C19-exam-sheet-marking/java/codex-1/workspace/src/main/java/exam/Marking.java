package exam;

import java.math.BigDecimal;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;

public final class Marking {
    private Marking() {}

    public record Sheet(String sheetId, String candidateNumber) {}
    public record InitialBatch(String sessionNumber, Sheet[] sheets) {}
    public record Work(String sessionNumber, String gradingNumber, Sheet sheet, String requestId,
                       boolean regrade) {}

    public record SessionView(String sessionNumber, String status, long graded, int grading,
                              int waiting, long failed) {}
    public record GradingView(String sessionNumber, String gradingNumber, Sheet sheet, String status,
                              BigDecimal score, String error) {}

    public enum AdmissionStatus { ACCEPTED, FULL, CLOSED, CONFLICT }
    public record Admission(AdmissionStatus status, String gradingNumber) {}

    static Work original(String sessionNumber, Sheet sheet) {
        String gradingNumber = "G-" + key(sessionNumber + "\n" + sheet.sheetId());
        return new Work(sessionNumber, gradingNumber, sheet, "original-" + gradingNumber, false);
    }

    static String key(String value) {
        try {
            return HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8)));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }
}
