package org.examboard.marking;

import io.superdurable.dex.FlowInfo;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;
import java.time.Duration;
import java.util.List;
import org.examboard.marking.MarkingTypes.AdmissionResult;
import org.examboard.marking.MarkingTypes.SessionCounts;
import org.examboard.marking.MarkingSessionFlow.SessionStart;
import org.examboard.marking.MarkingSessionFlow.SheetSubmission;

/**
 * The application boundary. Every user action is one method here:
 * start a session, send a sheet from a station, read session counts, read one grading.
 */
public final class MarkingController {

    public enum StartOutcome { STARTED, ALREADY_EXISTS }

    /** What a scanning station is told. */
    public enum SubmitOutcome {
        ACCEPTED,
        /** The session is full or busy: send the sheet again later. */
        SEND_AGAIN_LATER,
        /** The session has ended (or never existed): the sheet is refused. */
        SESSION_ENDED
    }

    public record SessionView(boolean open, SessionCounts counts) {}

    public record GradingView(String gradingNumber, String status, Integer score) {}

    private static final int LOCK_RETRIES = 5;

    private final DexRuntime dex;

    public MarkingController(DexRuntime dex) {
        this.dex = dex;
    }

    /** Starts a session with its first batch (1 to 2,000 sheets). Safe to repeat for the same session number. */
    public StartOutcome startSession(String sessionNumber, List<SheetSubmission> firstBatch) {
        if (firstBatch == null || firstBatch.isEmpty() || firstBatch.size() > MarkingSessionFlow.MAX_WAITING_SHEETS) {
            throw new IllegalArgumentException("first batch must hold 1 to " + MarkingSessionFlow.MAX_WAITING_SHEETS + " sheets");
        }
        try {
            dex.client().startFlow(dex.sessionFlow(), MarkingTypes.sessionFlowId(sessionNumber),
                    new SessionStart(sessionNumber, firstBatch), StartFlowOptions.newBuilder()
                            .requestId("start-" + sessionNumber)
                            .idReusePolicy(IdReusePolicy.DISALLOW)
                            .timeout(Duration.ofDays(30))
                            .build());
            return StartOutcome.STARTED;
        } catch (FlowAlreadyStartedException exists) {
            return StartOutcome.ALREADY_EXISTS;
        }
    }

    /** A station sends one sheet. Sheet IDs are unique within a session. */
    public SubmitOutcome submitSheet(String sessionNumber, SheetSubmission sheet) {
        var stub = dex.client().newRpcStub(MarkingSessionFlow.class, MarkingTypes.sessionFlowId(sessionNumber));
        for (int attempt = 1; ; attempt++) {
            try {
                AdmissionResult result = dex.client().invokeRPC(stub::submitSheet, sheet);
                return AdmissionResult.ACCEPTED.equals(result.outcome())
                        ? SubmitOutcome.ACCEPTED
                        : SubmitOutcome.SEND_AGAIN_LATER;
            } catch (RpcLockConflictException busy) {
                // Another sheet is being admitted right now. Retry briefly, then ask the station to retry.
                if (attempt >= LOCK_RETRIES) {
                    return SubmitOutcome.SEND_AGAIN_LATER;
                }
                pause(20L * attempt);
            } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException | FlowClosingException ended) {
                return SubmitOutcome.SESSION_ENDED;
            }
        }
    }

    /** Graded, grading, and waiting sheets of a session, readable while open and after it ended. */
    public SessionView getSession(String sessionNumber) {
        String flowId = MarkingTypes.sessionFlowId(sessionNumber);
        var stub = dex.client().newRpcStub(MarkingSessionFlow.class, flowId);
        SessionCounts counts = dex.client().invokeRPC(stub::getSessionCounts);
        FlowInfo info = dex.client().describeFlow(flowId);
        return new SessionView(info.getStatus() == FlowStatus.RUNNING, counts);
    }

    /** One grading, looked up by its grading number. */
    public GradingView getGrading(String gradingNumber) {
        var flow = dex.gradingFlow();
        AttributeValues values = dex.client().getAttributes(gradingNumber, flow.gradingStatus, flow.sheetScore);
        return new GradingView(gradingNumber,
                values.get(flow.gradingStatus).orElse("IN_PROGRESS"),
                values.get(flow.sheetScore).orElse(null));
    }

    /** The grading number the session gives a sheet; markers use it to look the grading up. */
    public static String gradingNumberOf(String sessionNumber, String sheetId) {
        return MarkingTypes.gradingNumber(MarkingTypes.sessionFlowId(sessionNumber), sheetId);
    }

    private static void pause(long millis) {
        try {
            Thread.sleep(millis);
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
        }
    }
}
