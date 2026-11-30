package exam;

import exam.Dtos.*;
import io.grpc.Status;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;

import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

/** Minimal controller: starts sessions, triggers every user action, reads state. */
public class SessionController {
    public enum Outcome { ACCEPTED, ALREADY_ACCEPTED, SESSION_FULL, SESSION_BUSY, SESSION_ENDED, SESSION_NOT_FOUND, INVALID }

    public record SheetResult(String sheetId, Outcome outcome) {}

    private final Client client;
    private final SessionFlow sessionFlow;
    private final GradingFlow gradingFlow;

    public SessionController(Client client, SessionFlow sessionFlow, GradingFlow gradingFlow) {
        this.client = client;
        this.sessionFlow = sessionFlow;
        this.gradingFlow = gradingFlow;
    }

    /** Start a session with its first batch. Returns the run ID; throws FlowAlreadyStartedException if the number is taken. */
    public String startSession(String sessionNumber, List<Sheet> firstBatch) {
        if (sessionNumber == null || sessionNumber.isBlank()) throw new IllegalArgumentException("sessionNumber required");
        List<Sheet> batch = firstBatch == null ? List.of() : firstBatch;
        if (batch.size() > SessionFlow.MAX_WAITING) throw new IllegalArgumentException("first batch exceeds " + SessionFlow.MAX_WAITING + " sheets");
        for (Sheet s : batch) validate(s);
        return client.startFlow(sessionFlow, SessionFlow.sessionFlowId(sessionNumber),
                new SessionStart(sessionNumber, batch), StartFlowOptions.newBuilder().build());
    }

    /** A station sends one sheet. SESSION_FULL / SESSION_BUSY mean: send it again later. */
    public SheetResult submitSheet(String sessionNumber, Sheet sheet) {
        if (!valid(sheet)) return new SheetResult(sheet == null ? null : sheet.sheetId(), Outcome.INVALID);
        String flowId = SessionFlow.sessionFlowId(sessionNumber);
        String k = SessionFlow.key(sheet.sheetId());
        RPCInvokeOptions options = RPCInvokeOptions.newBuilder()
                .addLockAttributeMapInstance(sessionFlow.sheets, k)
                .addLoadAttributeMapInstance(sessionFlow.sheets, k)
                .build();
        int lockConflicts = 0, exhausted = 0;
        while (true) {
            try {
                SessionFlow stub = client.newRpcStub(SessionFlow.class, flowId);
                SubmitResult r = client.invokeRPC(stub::submitSheet, sheet, options);
                return new SheetResult(sheet.sheetId(), switch (r.outcome()) {
                    case SessionFlow.OUTCOME_ACCEPTED -> Outcome.ACCEPTED;
                    case SessionFlow.OUTCOME_DUPLICATE -> Outcome.ALREADY_ACCEPTED;
                    default -> Outcome.SESSION_FULL;
                });
            } catch (RpcLockConflictException conflict) {
                if (++lockConflicts > 8) return new SheetResult(sheet.sheetId(), Outcome.SESSION_BUSY);
                sleep(25L * lockConflicts);
            } catch (FlowClosingException closing) {
                return new SheetResult(sheet.sheetId(), Outcome.SESSION_ENDED);
            } catch (FlowNotActiveOrNotFoundException | FlowNotFoundException gone) {
                return new SheetResult(sheet.sheetId(), exists(flowId) ? Outcome.SESSION_ENDED : Outcome.SESSION_NOT_FOUND);
            } catch (DexServiceException e) {
                // A full waiting Channel rejects the publish as a whole (a racing admission used the last room).
                if (e.getCode() == Status.Code.RESOURCE_EXHAUSTED) {
                    if (++exhausted > 4) return new SheetResult(sheet.sheetId(), Outcome.SESSION_FULL);
                    continue;
                }
                throw e;
            }
        }
    }

    public List<SheetResult> submitSheets(String sessionNumber, List<Sheet> sheets) {
        List<SheetResult> out = new ArrayList<>();
        for (Sheet s : sheets) out.add(submitSheet(sessionNumber, s));
        return out;
    }

    /** Graded / being graded / waiting counts, plus OPEN or ENDED. Empty when the session is unknown. */
    public Optional<SessionStatus> getSession(String sessionNumber) {
        String flowId = SessionFlow.sessionFlowId(sessionNumber);
        FlowInfo info;
        try {
            info = client.describeFlow(flowId);
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            return Optional.empty();
        }
        String state = switch (info.getStatus()) {
            case RUNNING -> "OPEN";
            case COMPLETED -> "ENDED";
            default -> "ABORTED";
        };
        try {
            SessionFlow stub = client.newRpcStub(SessionFlow.class, flowId);
            SessionStatus s = client.invokeRPC(stub::getSessionStatus);
            return Optional.of(new SessionStatus(sessionNumber, state, s.graded(), s.failed(), s.grading(), s.waiting(), s.total()));
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            return Optional.empty();
        }
    }

    /** Look up one grading job by its grading number. */
    public Optional<GradingInfo> getGrading(String gradingNumber) {
        try {
            AttributeValues v = client.getAttributes(gradingNumber, gradingFlow.status, gradingFlow.score,
                    gradingFlow.sessionNumber, gradingFlow.sheetId, gradingFlow.candidateNumber);
            return Optional.of(new GradingInfo(gradingNumber, v.get(gradingFlow.status).orElse(null),
                    v.get(gradingFlow.sessionNumber).orElse(null), v.get(gradingFlow.sheetId).orElse(null),
                    v.get(gradingFlow.candidateNumber).orElse(null), v.get(gradingFlow.score).orElse(null)));
        } catch (FlowNotFoundException e) {
            return Optional.empty();
        }
    }

    private boolean exists(String flowId) {
        try {
            client.describeFlow(flowId);
            return true;
        } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException e) {
            return false;
        }
    }

    private static boolean valid(Sheet s) {
        return s != null && s.sheetId() != null && !s.sheetId().isBlank()
                && s.candidateNumber() != null && !s.candidateNumber().isBlank();
    }

    private static void validate(Sheet s) {
        if (!valid(s)) throw new IllegalArgumentException("every sheet needs sheetId and candidateNumber");
    }

    private static void sleep(long ms) {
        try {
            Thread.sleep(ms);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }
}
