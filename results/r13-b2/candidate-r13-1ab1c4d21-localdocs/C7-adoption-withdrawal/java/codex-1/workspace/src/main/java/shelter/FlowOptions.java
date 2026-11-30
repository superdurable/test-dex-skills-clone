package shelter;

import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.StepDurability;
import io.superdurable.dex.StepOptions;
import java.time.Duration;

final class FlowOptions {
    private FlowOptions() {}

    static StepOptions.Builder externalWork() {
        return StepOptions.newBuilder()
                .executeDurability(StepDurability.SYNC)
                .executeMethodTimeout(Duration.ofSeconds(45))
                .heartbeatTimeout(Duration.ofSeconds(45))
                .executeRetry(RetryPolicy.newBuilder().maximumInterval(Duration.ofSeconds(30))
                        .totalDuration(Duration.ofDays(30)).build());
    }

    static StepOptions.Builder stateChange() {
        return StepOptions.newBuilder()
                .executeDurability(StepDurability.SYNC)
                .executeMethodTimeout(Duration.ofSeconds(5))
                .executeRetry(RetryPolicy.newBuilder().totalDuration(Duration.ofSeconds(10)).build());
    }
}
