package org.examboard.marking;

import io.superdurable.dex.Attribute;
import io.superdurable.dex.Client;
import io.superdurable.dex.Context;
import io.superdurable.dex.Flow;
import io.superdurable.dex.PersistenceSchema;
import io.superdurable.dex.RPC;
import io.superdurable.dex.RPCResult;
import io.superdurable.dex.RetryPolicy;
import io.superdurable.dex.Step;
import io.superdurable.dex.StepDecision;
import io.superdurable.dex.StepList;
import io.superdurable.dex.StepOptions;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import java.time.Duration;
import java.util.function.Supplier;
import org.examboard.marking.MarkingTypes.GradingReport;
import org.examboard.marking.MarkingTypes.GradingResult;

/**
 * Grades one sheet. The Flow ID is the grading number, so markers can look it up by that number.
 * A simple version: call the scoring service, record the result, report to the session.
 */
public class SheetGradingFlow implements Flow<SheetGradingFlow.GradingRequest> {

    /** Grading job input. The grading number is the grading Flow's ID. */
    public record GradingRequest(String sessionFlowId, String gradingNumber, String sheetId, String imageRef) {}

    public final Attribute<String> gradingStatus = Attribute.define("grading-status", String.class);
    public final Attribute<Integer> sheetScore = Attribute.define("sheet-score", Integer.class);

    private final ScoringService scoring;
    private final Supplier<Client> client;

    private final ScoreSheet scoreSheet = new ScoreSheet();
    private final RecordGradingFailure recordGradingFailure = new RecordGradingFailure();
    private final ReportSheetGraded reportSheetGraded = new ReportSheetGraded();

    public SheetGradingFlow(ScoringService scoring, Supplier<Client> client) {
        this.scoring = scoring;
        this.client = client;
    }

    @Override
    public StepList<GradingRequest> getSteps() {
        return StepList.startStep(scoreSheet).otherSteps(recordGradingFailure, reportSheetGraded);
    }

    @Override
    public PersistenceSchema getPersistenceSchema() {
        return PersistenceSchema.of(gradingStatus, sheetScore);
    }

    @RPC
    public RPCResult<GradingResult> getGradingResult(Context context) {
        return RPCResult.of(new GradingResult(null, gradingStatus.get(context), sheetScore.get(context)));
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Send the sheet to the scoring service and store the score."
    final class ScoreSheet implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepOptions getStepOptions() {
            // A grade takes one minute to one hour and the call stays silent meanwhile, so the
            // heartbeat timeout matches the method timeout. Retry total ~ attempts x timeout + backoff.
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(75))
                    .heartbeatTimeout(Duration.ofMinutes(75))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(3)
                            .initialInterval(Duration.ofSeconds(10))
                            .maximumInterval(Duration.ofMinutes(5))
                            .totalDuration(Duration.ofHours(4))
                            .build())
                    .onExecuteFailureProceedTo(RecordGradingFailure.class)
                    .build();
        }

        @Override
        public StepDecision execute(Context context, GradingRequest request) {
            ScoringService.ScoreResult result =
                    scoring.scoreSheet(request.gradingNumber(), request.sheetId(), request.imageRef());
            gradingStatus.set(context, GradingReport.GRADED);
            sheetScore.set(context, result.score());
            return StepDecision.goTo(ReportSheetGraded.class,
                    new GradingReport(request.sessionFlowId(), request.gradingNumber(), GradingReport.GRADED, result.score()));
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Mark the sheet as not gradable after the scoring service kept failing, and report it."
    final class RecordGradingFailure implements Step<GradingRequest> {
        @Override
        public Class<GradingRequest> getInputType() {
            return GradingRequest.class;
        }

        @Override
        public StepDecision execute(Context context, GradingRequest request) {
            gradingStatus.set(context, GradingReport.FAILED);
            return StepDecision.goTo(ReportSheetGraded.class,
                    new GradingReport(request.sessionFlowId(), request.gradingNumber(), GradingReport.FAILED, null));
        }
    }

    // dex:group group-id:grading group-label:"Grading"
    // dex:explanation text:"Tell the marking session that this sheet is finished so its slot is freed."
    final class ReportSheetGraded implements Step<GradingReport> {
        @Override
        public Class<GradingReport> getInputType() {
            return GradingReport.class;
        }

        @Override
        public StepOptions getStepOptions() {
            return StepOptions.newBuilder()
                    .executeMethodTimeout(Duration.ofMinutes(1))
                    .executeRetry(RetryPolicy.newBuilder()
                            .maximumAttempts(30)
                            .initialInterval(Duration.ofSeconds(1))
                            .maximumInterval(Duration.ofMinutes(1))
                            .totalDuration(Duration.ofHours(2))
                            .build())
                    .build();
        }

        @Override
        public StepDecision execute(Context context, GradingReport report) {
            MarkingSessionFlow stub =
                    client.get().newRpcStub(MarkingSessionFlow.class, report.sessionFlowId());
            try {
                client.get().invokeRPC(stub::recordSheetGraded, report);
            } catch (FlowNotActiveOrNotFoundException sessionGone) {
                // The session was stopped by an operator; nothing is left to report to.
            }
            return StepDecision.gracefulComplete(
                    new GradingResult(report.gradingNumber(), report.outcome(), report.score()));
        }
    }
}
