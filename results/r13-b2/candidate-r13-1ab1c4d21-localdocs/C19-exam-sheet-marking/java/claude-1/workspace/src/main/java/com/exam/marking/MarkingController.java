package com.exam.marking;

import com.exam.marking.Dtos.*;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.time.Duration;
import java.util.*;

/**
 * Minimal controller: starts sessions, receives sheets from stations, regrades, reads state.
 * Owns Flow IDs and request IDs; the Flows own the decisions.
 */
public class MarkingController {
    public enum StartOutcome { STARTED, ALREADY_EXISTS, INVALID }

    /** Per-sheet answer to a station. FULL, BUSY: send again later. ENDED: the session is over. */
    public enum SheetOutcome { ACCEPTED, FULL, BUSY, ENDED, UNKNOWN_SESSION, INVALID }

    public record SessionStatus(String sessionNumber, String state, Counts counts) {}

    public enum RegradeOutcome { STARTED, ALREADY_RUNNING, UNKNOWN_GRADING }

    private final Client client;
    private final SessionFlow sessionFlow;
    private final GradingFlow gradingFlow;

    public MarkingController(DexRuntime runtime, SessionFlow sessionFlow, GradingFlow gradingFlow) {
        this.client = runtime.client();
        this.sessionFlow = sessionFlow;
        this.gradingFlow = gradingFlow;
    }

    public static String flowId(String sessionNumber) {
        return "session-" + sessionNumber;
    }

    private static boolean blank(String s) {
        return s == null || s.isBlank();
    }

    /** Starts a session with its first batch of sheets. */
    public StartOutcome startSession(String sessionNumber, List<Sheet> firstBatch) {
        if (blank(sessionNumber) || sessionNumber.contains("/") || firstBatch == null) return StartOutcome.INVALID;
        for (Sheet s : firstBatch) {
            if (s == null || blank(s.sheetId()) || blank(s.candidateNumber())) return StartOutcome.INVALID;
        }
        if (new HashSet<>(firstBatch.stream().map(Sheet::sheetId).toList()).size() > SessionFlow.MAX_WAITING) {
            return StartOutcome.INVALID; // more than the session may keep waiting
        }
        String id = flowId(sessionNumber);
        try {
            client.startFlow(sessionFlow, id, new SessionStart(sessionNumber, firstBatch), StartFlowOptions.newBuilder()
                    .requestId("start-" + id + "-" + Objects.hash(firstBatch)) // a retry of the same start is recognised; another batch under the same number is refused
                    .ignoreAlreadyStarted(true)
                    .build());
            return StartOutcome.STARTED;
        } catch (FlowAlreadyStartedException e) {
            return StartOutcome.ALREADY_EXISTS;
        }
    }

    /** A burst of sheets from a station. Each sheet gets its own answer. */
    public Map<String, SheetOutcome> submitSheets(String sessionNumber, List<Sheet> sheets) {
        Map<String, SheetOutcome> out = new LinkedHashMap<>();
        for (Sheet s : sheets) {
            out.put(s == null ? "null" : String.valueOf(s.sheetId()), submitSheet(sessionNumber, s));
        }
        return out;
    }

    public SheetOutcome submitSheet(String sessionNumber, Sheet sheet) {
        if (blank(sessionNumber) || sheet == null || blank(sheet.sheetId()) || blank(sheet.candidateNumber())) {
            return SheetOutcome.INVALID;
        }
        String id = flowId(sessionNumber);
        SessionFlow stub = client.newRpcStub(SessionFlow.class, id);
        RPCInvokeOptions opts = RPCInvokeOptions.newBuilder()
                .addLoadAttributeMapInstance(sessionFlow.sheets, SessionFlow.sheetKey(sheet.sheetId()))
                .build();
        long backoff = 20;
        for (int attempt = 0; attempt < 12; attempt++) {
            try {
                SubmitResult r = client.invokeRPC(stub::submitSheet, sheet, opts);
                return r == SubmitResult.FULL ? SheetOutcome.FULL : SheetOutcome.ACCEPTED;
            } catch (RpcLockConflictException busy) {
                // Another submit or a Step holds the counts for a moment; try again shortly.
                try {
                    Thread.sleep(backoff + new Random().nextInt(30));
                } catch (InterruptedException ie) {
                    Thread.currentThread().interrupt();
                    return SheetOutcome.BUSY;
                }
                backoff = Math.min(backoff * 2, 400);
            } catch (FlowClosingException closing) {
                return SheetOutcome.ENDED;
            } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException gone) {
                try {
                    client.describeFlow(id);
                    return SheetOutcome.ENDED;
                } catch (FlowNotFoundException missing) {
                    return SheetOutcome.UNKNOWN_SESSION;
                }
            }
        }
        return SheetOutcome.BUSY;
    }

    /** Graded, being graded and waiting counts, plus whether the session is still open. */
    public Optional<SessionStatus> sessionStatus(String sessionNumber) {
        String id = flowId(sessionNumber);
        try {
            FlowInfo info = client.describeFlow(id);
            Counts c = client.getAttributes(id, sessionFlow.counts).get(sessionFlow.counts).orElse(Counts.ZERO);
            return Optional.of(new SessionStatus(sessionNumber,
                    info.getStatus() == FlowStatus.RUNNING ? "OPEN" : "ENDED", c));
        } catch (FlowNotFoundException e) {
            return Optional.empty();
        }
    }

    /** One grading job, by its grading number. */
    public Optional<GradingRecord> grading(String gradingNumber) {
        try {
            return client.getAttributes(gradingNumber, gradingFlow.record).get(gradingFlow.record);
        } catch (FlowNotFoundException e) {
            return Optional.empty();
        }
    }

    /** Scores the sheet again under the same grading number. Not allowed while a grading runs. */
    public RegradeOutcome regrade(String gradingNumber) {
        Optional<GradingRecord> prev = grading(gradingNumber);
        if (prev.isEmpty()) return RegradeOutcome.UNKNOWN_GRADING;
        GradingRecord p = prev.get();
        GradingRequest req = new GradingRequest(p.gradingNumber(), p.sessionNumber(), p.sheetId(), p.candidateNumber());
        try {
            client.startFlow(gradingFlow, gradingNumber, req, StartFlowOptions.newBuilder()
                    .requestId(gradingNumber + "-regrade-" + UUID.randomUUID())
                    .idReusePolicy(IdReusePolicy.ALLOW_IF_NOT_RUNNING)
                    .timeout(Duration.ofHours(8))
                    .addAttribute(gradingFlow.record, GradingFlow.scoringRecord(req))
                    .build());
            return RegradeOutcome.STARTED;
        } catch (FlowAlreadyStartedException running) {
            return RegradeOutcome.ALREADY_RUNNING;
        }
    }
}
