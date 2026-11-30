package com.exam.marking;

import java.util.List;

/** Wire types shared by the Flows and the controller. */
public final class Dtos {
    private Dtos() {}

    public record Sheet(String sheetId, String candidateNumber) {}

    public record SessionStart(String sessionNumber, List<Sheet> sheets) {}

    /** Sheet counts of one session. */
    public record Counts(int waiting, int grading, int graded, int failed) {
        public static final Counts ZERO = new Counts(0, 0, 0, 0);
    }

    public record Assignment(int worker, Sheet sheet) {}

    public record Finish(int worker, boolean graded) {}

    public record GradingRequest(String gradingNumber, String sessionNumber, String sheetId, String candidateNumber) {}

    /** What markers see of one grading job. status: SCORING, GRADED or FAILED. */
    public record GradingRecord(String gradingNumber, String sessionNumber, String sheetId,
                                String candidateNumber, String status, Integer score) {}

    public enum SubmitResult { ACCEPTED, DUPLICATE, FULL }
}
