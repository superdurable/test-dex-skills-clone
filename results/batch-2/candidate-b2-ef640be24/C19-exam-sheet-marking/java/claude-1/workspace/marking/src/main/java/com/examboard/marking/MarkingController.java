package com.examboard.marking;

import com.examboard.marking.MarkingSessionFlow.Sheet;
import com.examboard.marking.MarkingSessionFlow.SheetOutcome;
import com.examboard.marking.MarkingSessionFlow.SheetReceipt;
import com.examboard.marking.MarkingSessionFlow.StartSession;
import com.examboard.marking.MarkingSessionFlow.SubmitSheets;
import com.examboard.marking.MarkingSessionFlow.SubmitSheetsResult;
import io.superdurable.dex.AttributeValues;
import io.superdurable.dex.Client;
import io.superdurable.dex.FlowInfo;
import io.superdurable.dex.FlowStatus;
import io.superdurable.dex.IdReusePolicy;
import io.superdurable.dex.StartFlowOptions;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.ThreadLocalRandom;

/**
 * The boundary of the application: starts sessions, takes sheets from stations, and reads state.
 * It chooses Flow IDs and request IDs; the Flows own every decision.
 */
public final class MarkingController {

    private static final int LOCK_CONFLICT_ATTEMPTS = 20;

    private final Client client;
    private final MarkingSessionFlow sessionFlow;
    private final SheetGradingFlow gradingFlow;

    public MarkingController(Client client, MarkingSessionFlow sessionFlow, SheetGradingFlow gradingFlow) {
        this.client = client;
        this.sessionFlow = sessionFlow;
        this.gradingFlow = gradingFlow;
    }

    public record SessionStarted(String sessionNumber, String flowId, List<SheetReceipt> firstBatch) {
    }

    public enum SessionState { OPEN, ENDED, STOPPED }

    public record SessionProgress(String sessionNumber, SessionState state, long waiting, long grading,
                                  long graded, long failed) {
    }

    public record GradingProgress(String gradingNumber, String status, Long marks, Long maxMarks) {
    }

    /**
     * Opens a session with its first batch (1 to {@value MarkingSessionFlow#MAX_WAITING_SHEETS} sheets).
     * Retrying the same call is safe. A session number that is already used throws
     * {@link SessionNumberTakenException}.
     */
    public SessionStarted startSession(String sessionNumber, List<Sheet> firstBatch) {
        if (sessionNumber == null || sessionNumber.isBlank() || sessionNumber.contains("/")) {
            throw new IllegalArgumentException("session number is required and must not contain '/'");
        }
        if (firstBatch == null || firstBatch.isEmpty() || firstBatch.size() > MarkingSessionFlow.MAX_WAITING_SHEETS) {
            throw new IllegalArgumentException("the first batch needs 1.."
                    + MarkingSessionFlow.MAX_WAITING_SHEETS + " sheets");
        }
        for (Sheet sheet : firstBatch) {
            if (sheet == null || sheet.sheetId() == null || sheet.sheetId().isBlank()) {
                throw new IllegalArgumentException("every sheet needs a sheet ID");
            }
        }
        String flowId = MarkingSessionFlow.flowId(sessionNumber);
        StringBuilder identity = new StringBuilder(sessionNumber);
        List<SheetReceipt> receipts = new ArrayList<>();
        long sequence = 1;
        for (Sheet sheet : firstBatch) {
            identity.append('|').append(sheet.sheetId()).append(',').append(sheet.stationId()).append(',')
                    .append(sheet.scanUri());
            receipts.add(new SheetReceipt(sheet.sheetId(), SheetOutcome.ACCEPTED,
                    MarkingSessionFlow.gradingNumber(flowId, sequence++)));
        }
        String requestId = UUID.nameUUIDFromBytes(identity.toString().getBytes(StandardCharsets.UTF_8)).toString();
        long count = firstBatch.size();
        try {
            // The counters start already covering the first batch, so no station can take its capacity.
            client.startFlow(sessionFlow, flowId, new StartSession(sessionNumber, List.copyOf(firstBatch)),
                    StartFlowOptions.newBuilder()
                            .requestId(requestId)
                            .idReusePolicy(IdReusePolicy.DISALLOW)
                            .ignoreAlreadyStarted(true)
                            .addAttribute(sessionFlow.waitingCount, count)
                            .addAttribute(sessionFlow.nextSequence, count)
                            .build());
        } catch (FlowAlreadyStartedException taken) {
            throw new SessionNumberTakenException(sessionNumber);
        }
        return new SessionStarted(sessionNumber, flowId, receipts);
    }

    public static final class SessionNumberTakenException extends RuntimeException {
        public SessionNumberTakenException(String sessionNumber) {
            super("session number already used: " + sessionNumber);
        }
    }

    /**
     * A station sends sheets. One receipt per sheet, in order. SEND_LATER: the session is full (or busy),
     * send again later. SESSION_ENDED: the session is over, the sheets are refused.
     */
    public List<SheetReceipt> submitSheets(String sessionNumber, List<Sheet> sheets) {
        String flowId = MarkingSessionFlow.flowId(sessionNumber);
        MarkingSessionFlow stub = client.newRpcStub(MarkingSessionFlow.class, flowId);
        SubmitSheets request = new SubmitSheets(List.copyOf(sheets));
        try {
            for (int attempt = 1; ; attempt++) {
                try {
                    // A lock conflict is rejected before the handler runs, so a retry cannot double-accept.
                    SubmitSheetsResult result = client.invokeRPC(stub::submitSheets, request);
                    return result.receipts();
                } catch (RpcLockConflictException busy) {
                    if (attempt == LOCK_CONFLICT_ATTEMPTS) {
                        return everySheet(sheets, SheetOutcome.SEND_LATER);
                    }
                    Thread.sleep(ThreadLocalRandom.current().nextLong(5, 20L * Math.min(attempt, 8)));
                }
            }
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            return everySheet(sheets, refusalOutcome(flowId));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return everySheet(sheets, SheetOutcome.SEND_LATER);
        }
    }

    /** Graded, being graded and waiting sheets of one session, read in one consistent request. */
    public Optional<SessionProgress> getSessionProgress(String sessionNumber) {
        String flowId = MarkingSessionFlow.flowId(sessionNumber);
        try {
            AttributeValues values = client.getAttributes(flowId, sessionFlow.waitingCount, sessionFlow.gradingCount,
                    sessionFlow.gradedCount, sessionFlow.failedCount);
            FlowInfo info = client.describeFlow(flowId);
            SessionState state = info.getStatus() == FlowStatus.RUNNING ? SessionState.OPEN
                    : info.getStatus() == FlowStatus.COMPLETED ? SessionState.ENDED : SessionState.STOPPED;
            return Optional.of(new SessionProgress(sessionNumber, state,
                    values.get(sessionFlow.waitingCount).orElse(0L), values.get(sessionFlow.gradingCount).orElse(0L),
                    values.get(sessionFlow.gradedCount).orElse(0L), values.get(sessionFlow.failedCount).orElse(0L)));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    /** Looks up one grading job by its grading number. */
    public Optional<GradingProgress> getGrading(String gradingNumber) {
        try {
            AttributeValues values = client.getAttributes(gradingNumber, gradingFlow.gradingStatus, gradingFlow.marks,
                    gradingFlow.maxMarks);
            return Optional.of(new GradingProgress(gradingNumber, values.get(gradingFlow.gradingStatus).orElse(null),
                    values.get(gradingFlow.marks).orElse(null), values.get(gradingFlow.maxMarks).orElse(null)));
        } catch (FlowNotFoundException missing) {
            return Optional.empty();
        }
    }

    private SheetOutcome refusalOutcome(String flowId) {
        try {
            client.describeFlow(flowId);
            return SheetOutcome.SESSION_ENDED;
        } catch (FlowNotFoundException missing) {
            return SheetOutcome.UNKNOWN_SESSION;
        }
    }

    private static List<SheetReceipt> everySheet(List<Sheet> sheets, SheetOutcome outcome) {
        List<SheetReceipt> receipts = new ArrayList<>();
        for (Sheet sheet : sheets) {
            receipts.add(new SheetReceipt(sheet == null ? null : sheet.sheetId(), outcome, null));
        }
        return receipts;
    }
}
