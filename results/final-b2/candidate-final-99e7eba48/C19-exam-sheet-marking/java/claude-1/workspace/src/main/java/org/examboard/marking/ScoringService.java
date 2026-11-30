package org.examboard.marking;

/** The external scoring service. The idempotency key lets a retried call return the same result. */
public interface ScoringService {

    ScoreResult scoreSheet(String idempotencyKey, String sheetId, String imageRef);

    record ScoreResult(int score, int maxScore) {}

    /** Stand-in used by the application: always the same result, no real service is called. */
    final class Fixed implements ScoringService {
        @Override
        public ScoreResult scoreSheet(String idempotencyKey, String sheetId, String imageRef) {
            return new ScoreResult(72, 100);
        }
    }
}
