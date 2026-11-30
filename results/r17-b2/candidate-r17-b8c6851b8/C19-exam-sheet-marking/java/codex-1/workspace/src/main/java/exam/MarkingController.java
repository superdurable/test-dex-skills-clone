package exam;

import com.fasterxml.jackson.databind.ObjectMapper;
import io.superdurable.dex.Client;
import io.superdurable.dex.RPCInvokeOptions;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.RpcLockConflictException;

import java.io.IOException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.concurrent.ThreadLocalRandom;

import exam.Marking.Admission;
import exam.Marking.AdmissionStatus;
import exam.Marking.GradingView;
import exam.Marking.InitialBatch;
import exam.Marking.SessionView;
import exam.Marking.Sheet;
import exam.Marking.Work;

final class MarkingController {
    private final Client dex;
    private final MarkingSessionFlow sessions;
    private final SheetGradingFlow grading;
    private final ObjectMapper json;

    MarkingController(Client dex, MarkingSessionFlow sessions, SheetGradingFlow grading, ObjectMapper json) {
        this.dex = dex;
        this.sessions = sessions;
        this.grading = grading;
        this.json = json;
    }

    record Started(String sessionNumber, String[] gradingNumbers) {}

    Started start(InitialBatch batch) throws IOException {
        if (batch == null || batch.sheets() == null || batch.sheets().length == 0) {
            throw new IllegalArgumentException("Supply a first batch with at least one sheet");
        }
        requireIdentifier(batch.sessionNumber(), "sessionNumber");
        if (batch.sheets().length > MarkingSessionFlow.MAX_WAITING) {
            throw new QueueFull("The first batch may contain at most 2000 sheets");
        }
        var sheetIds = new HashSet<String>();
        Work[] work = new Work[batch.sheets().length];
        for (int i = 0; i < work.length; i++) {
            Sheet sheet = batch.sheets()[i];
            validateSheet(sheet);
            if (!sheetIds.add(sheet.sheetId())) {
                throw new IllegalArgumentException("Sheet IDs must be unique in the first batch");
            }
            work[i] = Marking.original(batch.sessionNumber(), sheet);
        }
        String requestId = Marking.key(json.writeValueAsString(batch));
        dex.startFlow(sessions, sessionId(batch.sessionNumber()), null,
                sessions.startOptions(batch.sessionNumber(), work, false, requestId));
        return new Started(batch.sessionNumber(), Arrays.stream(work).map(Work::gradingNumber).toArray(String[]::new));
    }

    Admission add(String sessionNumber, Sheet sheet) {
        requireIdentifier(sessionNumber, "sessionNumber");
        validateSheet(sheet);
        Work work = Marking.original(sessionNumber, sheet);
        String flowId = sessionId(sessionNumber);
        try {
            return admit(flowId, work);
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
            session(sessionNumber);  // A missing session remains distinguishable from a closed one.
            return new Admission(AdmissionStatus.CLOSED, null);
        }
    }

    SessionView session(String sessionNumber) {
        requireIdentifier(sessionNumber, "sessionNumber");
        return dex.getAttributes(sessionId(sessionNumber), sessions.state).get(sessions.state)
                .orElseThrow().view();
    }

    GradingView grading(String gradingNumber) {
        requireIdentifier(gradingNumber, "gradingNumber");
        return dex.getAttributes(gradingNumber, grading.grading).get(grading.grading)
                .orElseThrow(UnknownGrading::new);
    }

    Admission regrade(String gradingNumber, String idempotencyKey) {
        requireIdentifier(idempotencyKey, "Idempotency-Key");
        GradingView previous = grading(gradingNumber);
        String sessionNumber = previous.sessionNumber();
        String requestId = "regrade-" + Marking.key(gradingNumber + "\n" + idempotencyKey);
        Work work = new Work(sessionNumber, gradingNumber, previous.sheet(), requestId, true);

        String mainId = sessionId(sessionNumber);
        try {
            Admission result = admit(mainId, work);
            if (result.status() != AdmissionStatus.CLOSED) {
                return result;
            }
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException ended) {
            // Check the committed business state below before opening post-session admission.
        }

        if (!session(sessionNumber).status().equals("CLOSED")) {
            throw new SessionUnavailable();
        }
        var accepted = sessions.admissions.instance(requestId);
        if (dex.getAttributes(mainId, accepted).get(accepted).isPresent()) {
            return new Admission(AdmissionStatus.ACCEPTED, gradingNumber);
        }
        String regradesId = "regrades-" + sessionNumber;
        dex.startFlow(sessions, regradesId, null,
                sessions.startOptions(sessionNumber, new Work[0], true, "regrade-queue"));
        return admit(regradesId, work);
    }

    private Admission admit(String flowId, Work work) {
        MarkingSessionFlow stub = dex.newRpcStub(MarkingSessionFlow.class, flowId);
        RPCInvokeOptions options = RPCInvokeOptions.newBuilder()
                .addLoadAttributeMapInstance(sessions.admissions, work.requestId())
                .build();
        for (int attempt = 0; ; attempt++) {
            try {
                return dex.invokeRPC(stub::admitSheet, work, options);
            } catch (RpcLockConflictException busy) {
                if (attempt == 24) {
                    throw busy;
                }
                int delay = Math.min(25 * (attempt + 1), 250);
                try {
                    Thread.sleep(ThreadLocalRandom.current().nextInt(delay, 2 * delay));
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    throw busy;
                }
            }
        }
    }

    private static String sessionId(String sessionNumber) {
        return "session-" + sessionNumber;
    }

    private static void validateSheet(Sheet sheet) {
        if (sheet == null) {
            throw new IllegalArgumentException("Each sheet must include sheetId and candidateNumber");
        }
        requireText(sheet.sheetId(), "sheetId");
        requireText(sheet.candidateNumber(), "candidateNumber");
    }

    private static void requireText(String value, String field) {
        if (value == null || value.isBlank() || value.length() > 128
                || value.codePoints().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException(field + " must contain 1 to 128 printable characters");
        }
    }

    private static void requireIdentifier(String value, String field) {
        if (value == null || !value.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")) {
            throw new IllegalArgumentException(field + " must contain 1 to 128 identifier characters");
        }
    }

    static final class QueueFull extends RuntimeException {
        QueueFull(String message) {
            super(message);
        }
    }

    static final class UnknownGrading extends RuntimeException {}
    static final class SessionUnavailable extends RuntimeException {}
}
