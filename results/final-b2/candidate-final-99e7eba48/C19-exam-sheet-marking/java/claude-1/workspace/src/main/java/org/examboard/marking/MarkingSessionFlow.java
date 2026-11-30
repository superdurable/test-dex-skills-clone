package org.examboard.marking;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.Channel;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepMovement;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.Wait;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Supplier;
import org.examboard.marking.MarkingTypes.AdmissionResult;
import org.examboard.marking.MarkingTypes.GradingBatch;
import org.examboard.marking.SheetGradingFlow.GradingRequest;
import org.examboard.marking.MarkingTypes.GradingNumbers;
import org.examboard.marking.MarkingTypes.GradingReport;
import org.examboard.marking.MarkingTypes.SessionCounts;
import org.examboard.marking.MarkingTypes.SessionSummary;

/**
 * One marking session. The Flow ID is the session number.
 *
 * <p>The waiting queue is the {@code arrivals} Channel itself, so "waiting" is its size and the
 * 2,000 cap is checked against it. One coordinator Step consumes arrivals only while fewer than 10
 * sheets are being graded, so the license limit holds by construction. Each sheet is graded by its
 * own top-level {@link SheetGradingFlow}, which reports back through {@link #recordSheetGraded}.
 */
public class MarkingSessionFlow implements Flow<MarkingSessionFlow.SessionStart> {

    /** One scanned sheet as sent by a scanning station. The sheet ID is unique within a session. */
    public record SheetSubmission(String sheetId, String scanningStation, String imageRef) {}

    public record SessionStart(String sessionNumber, List<SheetSubmission> firstBatch) {}

    public static final int MAX_CONCURRENT_GRADINGS = 10;
    public static final int MAX_WAITING_SHEETS = 2000;

    public final Attribute<Long> gradedCount = Attribute.define("graded-count", Long.class);
    public final Attribute<Long> failedCount = Attribute.define("failed-count", Long.class);
    public final Attribute<GradingNumbers> gradingInProgress =
            Attribute.define("grading-in-progress", GradingNumbers.class);
    /** Only a lock target: it serializes admission so the waiting cap cannot be overshot. */
    public final Attribute<Long> admissionGate = Attribute.define("admission-gate", Long.class);

    public final Channel<SheetSubmission> arrivals = Channel.define("sheet-arrivals", SheetSubmission.class);
    public final Channel<GradingReport> gradingReports = Channel.define("grading-reports", GradingReport.class);

    private final SheetGradingFlow gradingFlow;
    private final Supplier<Client> client;

    private final OpenSession openSession = new OpenSession();
    private final CoordinateGrading coordinateGrading = new CoordinateGrading();
    private final StartSheetGradings startSheetGradings = new StartSheetGradings();
    private final FailUnstartedGradings failUnstartedGradings = new FailUnstartedGradings();

    public MarkingSessionFlow(SheetGradingFlow gradingFlow, Supplier<Client> client) {
        this.gradingFlow = gradingFlow;
        this.client = client;
    }

    @Override
    public StepList<SessionStart> getSteps() {
        return StepList.startStep(openSession)
                .otherSteps(coordinateGrading, startSheetGradings, failUnstartedGradings);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(gradedCount, failedCount, gradingInProgress, admissionGate, arrivals, gradingReports);
    }

    // ---- RPCs ----

    /** Admits one sheet, or answers SESSION_FULL when 2,000 sheets already wait. */
    @RPC(lockAttributes = {"admission-gate"})
    public RPCResult<AdmissionResult> submitSheet(Context context, SheetSubmission sheet) {
        if (arrivals.size(context) >= MAX_WAITING_SHEETS) {
            return RPCResult.of(new AdmissionResult(AdmissionResult.SESSION_FULL));
        }
        arrivals.publish(context, sheet);
        return RPCResult.of(new AdmissionResult(AdmissionResult.ACCEPTED));
    }

    /** Called by a grading job when it is finished. Duplicate reports are ignored by the coordinator. */
    @RPC
    public void recordSheetGraded(Context context, GradingReport report) {
        gradingReports.publish(context, report);
    }

    @RPC
    public RPCResult<SessionCounts> getSessionCounts(Context context) {
        return RPCResult.of(countsOf(context));
    }

    private SessionCounts countsOf(Context context) {
        GradingNumbers inProgress = gradingInProgress.get(context);
        return new SessionCounts(
                orZero(gradedCount.get(context)),
                orZero(failedCount.get(context)),
                inProgress == null ? 0 : inProgress.numbers().size(),
                arrivals.size(context));
    }

    private static long orZero(Long value) {
        return value == null ? 0L : value;
    }

    // ---- Steps ----

    // dex:group group-id:session group-label:"Session"
    // dex:explanation text:"Accept the first batch of sheets from the scanning stations and open the session."
    final class OpenSession implements Step<SessionStart> {
        @Override
        public Class<SessionStart> getInputType() {
            return SessionStart.class;
        }

        @Override
        public StepDecision execute(Context context, SessionStart start) {
            List<SheetSubmission> batch = start.firstBatch();
            if (batch == null || batch.isEmpty()) {
                return StepDecision.forceFail("a session starts with a non-empty first batch");
            }
            if (batch.size() > MAX_WAITING_SHEETS) {
                return StepDecision.forceFail("first batch exceeds " + MAX_WAITING_SHEETS + " waiting sheets");
            }
            gradedCount.set(context, 0L);
            failedCount.set(context, 0L);
            gradingInProgress.set(context, new GradingNumbers(List.of()));
            for (SheetSubmission sheet : batch) {
                arrivals.publish(context, sheet);
            }
            return StepDecision.goTo(CoordinateGrading.class, null);
        }
    }

    // dex:group group-id:session group-label:"Session"
    // dex:explanation text:"Book finished gradings, take waiting sheets into free grading slots, and end the session when nothing is left."
    final class CoordinateGrading implements Step<Void> {
        @Override
        public Class<Void> getInputType() {
            return Void.class;
        }

        @Override
        public Wait waitFor(Context context, Void input) {
            int free = MAX_CONCURRENT_GRADINGS - inProgressOf(context).size();
            if (free > 0) {
                return Wait.anyOf(gradingReports.atLeast(1), arrivals.range(1, free));
            }
            return Wait.until(gradingReports.atLeast(1));
        }

        @Override
        public StepDecision execute(Context context, Void input) {
            List<String> inProgress = new ArrayList<>(inProgressOf(context));
            long graded = orZero(gradedCount.get(context));
            long failed = orZero(failedCount.get(context));

            for (GradingReport report : gradingReports.getConditionResults(context)) {
                // A report for a number not in progress is a duplicate delivery: ignore it.
                if (inProgress.remove(report.gradingNumber())) {
                    if (GradingReport.GRADED.equals(report.outcome())) {
                        graded++;
                    } else {
                        failed++;
                    }
                }
            }

            List<GradingRequest> toStart = new ArrayList<>();
            for (SheetSubmission sheet : arrivals.getConditionResults(context)) {
                String number = MarkingTypes.gradingNumber(context.getFlowId(), sheet.sheetId());
                if (inProgress.size() < MAX_CONCURRENT_GRADINGS && !inProgress.contains(number)) {
                    inProgress.add(number);
                    toStart.add(new GradingRequest(context.getFlowId(), number, sheet.sheetId(), sheet.imageRef()));
                }
            }

            gradedCount.set(context, graded);
            failedCount.set(context, failed);
            gradingInProgress.set(context, new GradingNumbers(inProgress));

            if (!toStart.isEmpty()) {
                return StepDecision.goTo(StartSheetGradings.class, new GradingBatch(toStart));
            }
            if (inProgress.isEmpty()) {
                // Atomic: ends the session only if no sheet arrived meanwhile; otherwise keep going.
                return StepDecision.forceCompleteIfChannelsEmpty(
                        new SessionSummary(graded, failed),
                        StepMovement.of(CoordinateGrading.class, (Void) null),
                        arrivals,
                        gradingReports);
            }
            return StepDecision.goTo(CoordinateGrading.class, null);
        }
    }

    // dex:group group-id:session group-label:"Session"
    // dex:explanation text:"Start one grading job per sheet taken from the queue, each under its own grading number."
    final class StartSheetGradings implements Step<GradingBatch> {
        @Override
        public Class<GradingBatch> getInputType() {
            return GradingBatch.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(2))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(10)
                            .initialInterval(Duration.ofSeconds(1))
                            .maximumInterval(Duration.ofSeconds(30))
                            .totalDuration(Duration.ofMinutes(30))
                            .build())
                    .onExecuteFailureProceedTo(FailUnstartedGradings.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, GradingBatch batch) {
            for (GradingRequest request : batch.requests()) {
                // Stable Flow ID and request ID: a retry of this Step starts nothing twice.
                client.get().startFlow(gradingFlow, request.gradingNumber(), request, StartFlowOptions.newBuilder()
                        .requestId(request.gradingNumber())
                        .ignoreAlreadyStarted(true)
                        .idReusePolicy(IdReusePolicy.DISALLOW)
                        .timeout(Duration.ofHours(12))
                        .build());
            }
            return StepDecision.goTo(CoordinateGrading.class, null);
        }
    }

    // dex:group group-id:session group-label:"Session"
    // dex:explanation text:"Count sheets whose grading job could not be started as failed so the session can still end."
    final class FailUnstartedGradings implements Step<GradingBatch> {
        @Override
        public Class<GradingBatch> getInputType() {
            return GradingBatch.class;
        }

        @Override
        public StepDecision execute(Context context, GradingBatch batch) {
            for (GradingRequest request : batch.requests()) {
                gradingReports.publish(context, new GradingReport(request.sessionFlowId(), request.gradingNumber(), GradingReport.FAILED, null));
            }
            return StepDecision.goTo(CoordinateGrading.class, null);
        }
    }

    private List<String> inProgressOf(Context context) {
        GradingNumbers numbers = gradingInProgress.get(context);
        return numbers == null ? List.of() : numbers.numbers();
    }
}
