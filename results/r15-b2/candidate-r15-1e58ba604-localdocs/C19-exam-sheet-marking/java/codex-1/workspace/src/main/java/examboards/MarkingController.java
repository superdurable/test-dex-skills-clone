package examboards;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;
import java.util.stream.IntStream;

import examboards.Marking.Admission;
import examboards.Marking.AdmissionStatus;
import examboards.Marking.Job;
import examboards.Marking.Progress;
import examboards.Marking.Sheet;
import examboards.MarkingSessionFlow.QueueState;

final class MarkingController {
    private static final int MAX_BODY_BYTES = 4_000_000;
    private final Client dex;
    private final MarkingSessionFlow sessions;
    private final GradingJobFlow grades;
    private final ObjectMapper json;

    MarkingController(Client dex, MarkingSessionFlow sessions, GradingJobFlow grades, ObjectMapper json) {
        this.dex = dex;
        this.sessions = sessions;
        this.grades = grades;
        this.json = json;
    }

    record StartBatch(String requestId, List<Sheet> sheets) {}
    record Started(String sessionNumber, String runId, List<String> gradingNumbers, int retryLaterFromIndex) {}
    record SubmitSheet(String requestId, Sheet sheet) {}
    record Regrade(String requestId, String expectedRunId) {}
    record GradeView(String runId, FlowStatus status, Job job, GradingJobFlow.Result result) {}
    private record Reply(int status, Object body) {}

    void register(HttpServer server) {
        server.createContext("/", this::handle);
    }

    private void handle(HttpExchange exchange) throws IOException {
        try (exchange) {
            Reply reply;
            try {
                reply = route(exchange);
            } catch (IllegalArgumentException invalid) {
                reply = error(400, invalid.getMessage());
            } catch (FlowAlreadyStartedException conflict) {
                reply = error(409, "Session number already exists");
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                reply = error(404, "No matching marking session or grading job");
            } catch (RpcLockConflictException busy) {
                reply = error(503, "Session is busy. Retry with the same requestId");
            } catch (DexServiceException failure) {
                System.err.println("Dex request failed: " + failure.getCode() + " " + failure.getSubStatus());
                reply = error(503, "Dex could not confirm the request. Retry with the same requestId");
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                reply = error(503, "Request interrupted. Retry with the same requestId");
            } catch (RuntimeException failure) {
                failure.printStackTrace(System.err);
                reply = error(500, "Internal marking error");
            }
            byte[] response = json.writeValueAsBytes(reply.body());
            exchange.getResponseHeaders().set("Content-Type", "application/json");
            if (reply.status() == 429 || reply.status() == 503) {
                exchange.getResponseHeaders().set("Retry-After", "1");
            }
            exchange.sendResponseHeaders(reply.status(), response.length);
            exchange.getResponseBody().write(response);
        }
    }

    private Reply route(HttpExchange exchange) throws IOException, InterruptedException {
        String[] path = exchange.getRequestURI().getPath().split("/", -1);
        if (path.length < 3 || path.length > 4) {
            return error(404, "Unknown endpoint");
        }
        boolean get = exchange.getRequestMethod().equals("GET");
        boolean post = exchange.getRequestMethod().equals("POST");
        if (path[1].equals("sessions")) {
            String number = identifier(path[2], "session number");
            if (path.length == 3 && post) {
                return new Reply(201, start(number, body(exchange, StartBatch.class)));
            }
            if (path.length == 3 && get) {
                return new Reply(200, progress(number));
            }
            if (path.length == 4 && path[3].equals("sheets") && post) {
                return admissionReply(submit(number, body(exchange, SubmitSheet.class)));
            }
        }
        if (path[1].equals("grading")) {
            String number = identifier(path[2], "grading number");
            if (!number.matches("[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")) {
                return error(404, "No matching grading job");
            }
            if (path.length == 3 && get) {
                return new Reply(200, grade(number));
            }
            if (path.length == 4 && path[3].equals("regrade") && post) {
                return regrade(number, body(exchange, Regrade.class));
            }
        }
        return error(404, "Unknown endpoint");
    }

    private Started start(String number, StartBatch batch) throws IOException {
        identifier(batch.requestId(), "requestId");
        if (batch.sheets() == null || batch.sheets().isEmpty()) {
            throw new IllegalArgumentException("Provide a nonempty first batch");
        }
        batch.sheets().forEach(MarkingController::validateSheet);
        String startId = Marking.key("start", batch.requestId(), json.writeValueAsString(batch.sheets()));
        int count = Math.min(batch.sheets().size(), MarkingSessionFlow.MAX_WAITING);
        List<Job> jobs = IntStream.range(0, count).mapToObj(index -> {
            String id = Marking.key("first-batch", number, startId, Integer.toString(index));
            return new Job(number, id, batch.sheets().get(index), id, null);
        }).toList();
        String runId = startQueue(Marking.sessionId(number), number, jobs, startId, IdReusePolicy.DISALLOW);
        return new Started(number, runId, jobs.stream().map(Job::gradingNumber).toList(),
                count < batch.sheets().size() ? count : -1);
    }

    private String startQueue(String flowId, String number, List<Job> jobs, String operationId,
                              IdReusePolicy reuse) {
        StartFlowOptions.Builder start = StartFlowOptions.newBuilder()
                .requestId(operationId)
                .ignoreAlreadyStarted(true)
                .idReusePolicy(reuse)
                .addAttribute(sessions.progress, new Progress(number, false, 0, 0, jobs.size(), 0))
                .addAttribute(sessions.queue, new QueueState(jobs, List.of(), true));
        if (reuse == IdReusePolicy.ALLOW_IF_NOT_RUNNING) {
            Job first = jobs.getFirst();
            start.addAttribute(sessions.receipts, first.operationId(), first);
        }
        return dex.startFlow(sessions, flowId, null, start.build());
    }

    private Admission submit(String number, SubmitSheet request) throws InterruptedException {
        String requestId = identifier(request.requestId(), "requestId");
        validateSheet(request.sheet());
        Job job = new Job(number, Marking.key("station-grade", number, requestId), request.sheet(),
                Marking.key("station-submit", requestId), null);
        return admit(Marking.sessionId(number), job);
    }

    private Admission admit(String flowId, Job job) throws InterruptedException {
        var receipt = sessions.receipts.instance(job.operationId());
        RPCInvokeOptions options = RPCInvokeOptions.newBuilder()
                .addLoadAttributeMapInstance(sessions.receipts, job.operationId())
                .build();
        for (int attempt = 0; ; attempt++) {
            try {
                MarkingSessionFlow rpc = dex.newRpcStub(MarkingSessionFlow.class, flowId);
                return dex.invokeRPC(rpc::admit, job, options);
            } catch (RpcLockConflictException busy) {
                if (attempt == 39) {
                    throw busy;
                }
                TimeUnit.MILLISECONDS.sleep(ThreadLocalRandom.current().nextLong(15, 70));
            } catch (FlowClosingException | FlowNotActiveOrNotFoundException | FlowNotFoundException closed) {
                AttributeValues values = dex.getAttributes(flowId, receipt, sessions.progress);
                Job accepted = values.get(receipt).orElse(null);
                if (accepted != null) {
                    return Admission.of(accepted.equals(job) ? AdmissionStatus.ACCEPTED
                            : AdmissionStatus.REQUEST_CONFLICT, accepted);
                }
                if (values.get(sessions.progress).orElseThrow().ended()) {
                    return Admission.of(AdmissionStatus.ENDED, job);
                }
                if (attempt < 39 && dex.describeFlow(flowId).getStatus() == FlowStatus.RUNNING) {
                    // A new regrade queue run can open between the failed admission and this read.
                    continue;
                }
                throw new IllegalStateException("Session stopped before its grading slots settled", closed);
            }
        }
    }

    private Reply regrade(String number, Regrade request) throws InterruptedException {
        String expectedRunId = identifier(request.expectedRunId(), "expectedRunId");
        String requestId = identifier(request.requestId(), "requestId");
        String operation = Marking.key("regrade", number, expectedRunId, requestId);
        GradeView current = grade(number);
        if (current.job().operationId().equals(operation)) {
            return admissionReply(Admission.of(AdmissionStatus.ACCEPTED, current.job()));
        }
        if (!expectedRunId.equals(current.runId()) || current.status() == FlowStatus.RUNNING) {
            return error(409, "Regrade requires the current terminal run ID");
        }

        Job job = new Job(current.job().sessionNumber(), number, current.job().sheet(), operation, expectedRunId);
        Admission inSession = admit(Marking.sessionId(job.sessionNumber()), job);
        if (inSession.status() != AdmissionStatus.ENDED) {
            return admissionReply(inSession);
        }

        String queueId = Marking.regradeQueueId(job.sessionNumber());
        for (int attempt = 0; attempt < 10; attempt++) {
            Admission inRegrades;
            try {
                inRegrades = admit(queueId, job);
            } catch (FlowNotFoundException missing) {
                inRegrades = Admission.of(AdmissionStatus.ENDED, job);
            }
            if (inRegrades.status() != AdmissionStatus.ENDED) {
                return admissionReply(inRegrades);
            }
            try {
                startQueue(queueId, job.sessionNumber(), List.of(job), operation, IdReusePolicy.ALLOW_IF_NOT_RUNNING);
                return admissionReply(Admission.of(AdmissionStatus.ACCEPTED, job));
            } catch (FlowAlreadyStartedException concurrentStart) {
                // A concurrent marker opened the queue. Submit to that run.
            }
        }
        return error(503, "Regrade queue changed. Retry with the same requestId");
    }

    private Progress progress(String number) {
        return dex.getAttributes(Marking.sessionId(number), sessions.progress)
                .get(sessions.progress).orElseThrow();
    }

    private GradeView grade(String number) {
        String id = Marking.gradingId(number);
        for (int attempt = 0; attempt < 5; attempt++) {
            FlowInfo run = dex.describeFlow(id);
            AttributeValues attributes = dex.getAttributes(id, grades.job, grades.result);
            FlowInfo confirmed = dex.describeFlow(id);
            if (confirmed.getRunId().equals(run.getRunId()) && confirmed.getStatus() == run.getStatus()) {
                GradingJobFlow.Result result = attributes.get(grades.result).orElse(null);
                if (result == null && run.getStatus() != FlowStatus.RUNNING) {
                    result = new GradingJobFlow.Result(null, "Grading run ended without a scoring reply");
                }
                return new GradeView(run.getRunId(), run.getStatus(), attributes.get(grades.job).orElseThrow(), result);
            }
        }
        throw new IllegalStateException("Grading run changed during lookup");
    }

    private <T> T body(HttpExchange exchange, Class<T> type) throws IOException {
        byte[] bytes = exchange.getRequestBody().readNBytes(MAX_BODY_BYTES + 1);
        if (bytes.length > MAX_BODY_BYTES) {
            throw new IllegalArgumentException("Request body exceeds 4 MB");
        }
        T value;
        try {
            value = json.readValue(bytes, type);
        } catch (IOException malformed) {
            throw new IllegalArgumentException("Invalid JSON request", malformed);
        }
        if (value == null) {
            throw new IllegalArgumentException("Request body is required");
        }
        return value;
    }

    private static String identifier(String value, String name) {
        if (value == null || value.isBlank() || value.length() > 128
                || value.chars().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException(name + " must contain 1 to 128 characters and no control characters");
        }
        return value;
    }

    private static void validateSheet(Sheet sheet) {
        if (sheet == null) {
            throw new IllegalArgumentException("Sheet is required");
        }
        identifier(sheet.sheetId(), "sheetId");
        identifier(sheet.candidateNumber(), "candidateNumber");
    }

    private static Reply admissionReply(Admission admission) {
        return switch (admission.status()) {
            case ACCEPTED -> new Reply(202, admission);
            case FULL -> error(429, "Session is full. Send the sheet again later using the same requestId", admission);
            case ENDED -> error(410, "Marking session has ended", admission);
            case ALREADY_QUEUED -> error(409, "Grading number is already queued or settling. Try again later", admission);
            case REQUEST_CONFLICT -> error(409, "requestId was used for a different sheet", admission);
        };
    }

    private static Reply error(int status, String message) {
        return new Reply(status, Map.of("error", message));
    }

    private static Reply error(int status, String message, Admission admission) {
        return new Reply(status, Map.of("error", message, "status", admission.status()));
    }
}
