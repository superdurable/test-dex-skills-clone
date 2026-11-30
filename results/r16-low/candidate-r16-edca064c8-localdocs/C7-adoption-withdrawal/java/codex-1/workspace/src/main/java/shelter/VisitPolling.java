package shelter;

import java.time.Duration;

final class VisitPolling {
    private VisitPolling() {}

    static Duration interval(int completedChecks) {
        if (completedChecks < 30) return Duration.ofSeconds(1);
        if (completedChecks < 42) return Duration.ofSeconds(5);
        return Duration.ofMinutes(1);
    }
}
