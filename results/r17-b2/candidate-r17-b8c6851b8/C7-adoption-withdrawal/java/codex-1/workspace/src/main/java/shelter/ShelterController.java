package shelter;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.DexServiceException;
import io.superdurable.dex.exceptions.FlowAlreadyStartedException;
import io.superdurable.dex.exceptions.FlowClosingException;
import io.superdurable.dex.exceptions.FlowNotActiveOrNotFoundException;
import io.superdurable.dex.exceptions.FlowNotFoundException;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Supplier;

final class ShelterController implements AutoCloseable {
    record ApplicationView(AdoptionApplicationFlow.Application application,
                           AdoptionApplicationFlow.Phase phase,
                           String visitNumber, String visitRunId, HomeVisitFlow.Phase visitOutcome,
                           AdoptionApplicationFlow.Cleanup withdrawalCleanup, String stoppedVisitNumber) {}
    record DecisionInput(AdoptionApplicationFlow.Decision decision) {}
    record RetryInput(String previousRunId) {}

    private final AdoptionApplicationFlow applications;
    private final VisitJobs visits;
    private final Client client;
    private final ObjectMapper json;
    private final HttpServer server;
    private final ExecutorService requests = Executors.newFixedThreadPool(12);

    ShelterController(int port, AdoptionApplicationFlow applications, VisitJobs visits,
                      Client client, ObjectMapper json) throws IOException {
        this.applications = applications;
        this.visits = visits;
        this.client = client;
        this.json = json;
        this.server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.setExecutor(requests);
        server.createContext("/", this::handle);
    }

    void start() {
        server.start();
    }

    int port() {
        return server.getAddress().getPort();
    }

    @Override
    public void close() {
        server.stop(1);
        requests.shutdownNow();
    }

    private void handle(HttpExchange request) throws IOException {
        try (request) {
            try {
                route(request);
            } catch (BadRequest | JsonProcessingException invalid) {
                reply(request, 400, Map.of("error", invalid instanceof BadRequest
                        ? invalid.getMessage() : "Invalid JSON request"));
            } catch (FlowNotFoundException | FlowNotActiveOrNotFoundException missing) {
                reply(request, 404, Map.of("error", "Application or visit not found"));
            } catch (VisitJobs.Conflict conflict) {
                reply(request, 409, Map.of("error", conflict.getMessage()));
            } catch (FlowAlreadyStartedException conflict) {
                reply(request, 409, Map.of("error", "Another start already owns this number"));
            } catch (DexServiceException unavailable) {
                System.err.println(unavailable);
                reply(request, 503, Map.of("error", "Dex could not confirm the operation. Retry or read state."));
            } catch (RuntimeException unexpected) {
                unexpected.printStackTrace(System.err);
                reply(request, 500, Map.of("error", "Unexpected workflow error"));
            }
        }
    }

    private void route(HttpExchange request) throws IOException {
        String[] path = request.getRequestURI().getPath().split("/", -1);
        String method = request.getRequestMethod();
        if (path.length == 2 && method.equals("POST")) {
            if (path[1].equals("applications")) {
                startApplication(request);
                return;
            }
            if (path[1].equals("visits")) {
                HomeVisitFlow.Visit visit = body(request, HomeVisitFlow.Visit.class);
                requireNumber(visit.visitNumber(), "visitNumber", 104);
                if (visit.applicationNumber() != null) requireNumber(visit.applicationNumber(), "applicationNumber", 100);
                VisitJobs.ClaimedVisit accepted = visits.startOrClaim(visit);
                reply(request, 202, accepted);
                return;
            }
        }
        if ((path.length == 3 || path.length == 4) && path[1].equals("applications")) {
            String number = requireNumber(path[2], "applicationNumber", 100);
            if (path.length == 3 && method.equals("GET")) {
                reply(request, 200, readApplication(number));
                return;
            }
            if (path.length == 4 && method.equals("POST") && applicationAction(request, number, path[3])) {
                return;
            }
        }
        if ((path.length == 3 || path.length == 4) && path[1].equals("visits")) {
            String number = requireNumber(path[2], "visitNumber", 104);
            if (path.length == 3 && method.equals("GET")) {
                reply(request, 200, visits.latest(number));
                return;
            }
            if (path.length == 4 && method.equals("POST") && visitAction(request, number, path[3])) {
                return;
            }
        }
        reply(request, 404, Map.of("error", "Unknown endpoint"));
    }

    private void startApplication(HttpExchange request) throws IOException {
        AdoptionApplicationFlow.Application input = body(request, AdoptionApplicationFlow.Application.class);
        String number = requireNumber(input.applicationNumber(), "applicationNumber", 100);
        requireText(input.applicant(), "applicant");
        requireText(input.animal(), "animal");
        String runId = client.startFlow(applications, applicationId(number), input,
                StartFlowOptions.newBuilder().idReusePolicy(IdReusePolicy.DISALLOW)
                        .requestId("initial-application").ignoreAlreadyStarted(true)
                        .addAttribute(applications.application, input)
                        .addAttribute(applications.phase, AdoptionApplicationFlow.Phase.WAITING_FOR_VISIT)
                        .build());
        ApplicationView view = readApplication(number);
        if (!view.application().equals(input)) {
            throw new VisitJobs.Conflict("Application number belongs to a different request");
        }
        reply(request, 202, Map.of("runId", runId, "application", view));
    }

    private ApplicationView readApplication(String number) {
        AttributeValues state = client.getAttributes(applicationId(number),
                applications.application, applications.phase, applications.claimedVisit,
                applications.visitOutcome, applications.cleanup, applications.stoppedVisitNumber);
        AdoptionApplicationFlow.Application application = state.get(applications.application).orElseThrow();
        return new ApplicationView(application, state.get(applications.phase).orElseThrow(),
                application.visit().visitNumber(),
                state.get(applications.claimedVisit).map(VisitJobs.ClaimedVisit::runId).orElse(null),
                state.get(applications.visitOutcome).orElse(null),
                state.get(applications.cleanup).orElse(null),
                state.get(applications.stoppedVisitNumber).orElse(null));
    }

    private boolean applicationAction(HttpExchange request, String number, String action) throws IOException {
        AdoptionApplicationFlow stub = client.newRpcStub(AdoptionApplicationFlow.class, applicationId(number));
        AdoptionApplicationFlow.Admission admission;
        switch (action) {
            case "withdraw" -> admission = applicationCommand(number, true, () -> client.invokeRPC(stub::withdraw));
            case "decision" -> {
                DecisionInput input = body(request, DecisionInput.class);
                if (input.decision() == null) throw new BadRequest("decision must be APPROVE or DECLINE");
                admission = applicationCommand(number, false, () -> client.invokeRPC(stub::submitDecision, input.decision()));
            }
            default -> { return false; }
        }
        int status = admission == AdoptionApplicationFlow.Admission.INELIGIBLE ? 409
                : admission == AdoptionApplicationFlow.Admission.ACCEPTED ? 202 : 200;
        reply(request, status, Map.of("admission", admission, "application", readApplication(number)));
        return true;
    }

    private AdoptionApplicationFlow.Admission applicationCommand(
            String number, boolean withdrawal, Supplier<AdoptionApplicationFlow.Admission> invoke) {
        try {
            return invoke.get();
        } catch (FlowNotActiveOrNotFoundException | FlowClosingException closed) {
            ApplicationView view = readApplication(number);
            return withdrawal && view.phase() == AdoptionApplicationFlow.Phase.WITHDRAWN
                    ? AdoptionApplicationFlow.Admission.ALREADY_RECEIVED : AdoptionApplicationFlow.Admission.CLOSED;
        }
    }

    private boolean visitAction(HttpExchange request, String number, String action) throws IOException {
        switch (action) {
            case "stop" -> {
                VisitJobs.VisitView current = visits.latest(number);
                HomeVisitFlow.Phase phase = visits.stop(new VisitJobs.ClaimedVisit(number, current.runId()));
                reply(request, phase == HomeVisitFlow.Phase.STOPPING ? 202 : 200,
                        Map.of("visitNumber", number, "runId", current.runId(), "phase", phase));
            }
            case "retry" -> {
                RetryInput input = body(request, RetryInput.class);
                requireText(input.previousRunId(), "previousRunId");
                reply(request, 202, Map.of("visitNumber", number, "runId", visits.retry(number, input.previousRunId())));
            }
            default -> { return false; }
        }
        return true;
    }

    private <T> T body(HttpExchange request, Class<T> type) throws IOException {
        byte[] bytes = request.getRequestBody().readNBytes(32769);
        if (bytes.length > 32768) throw new BadRequest("JSON request exceeds 32 KiB");
        T input = json.readValue(bytes, type);
        if (input == null) throw new BadRequest("JSON object is required");
        return input;
    }

    private void reply(HttpExchange request, int status, Object output) throws IOException {
        byte[] bytes = json.writeValueAsString(output).getBytes(StandardCharsets.UTF_8);
        request.getResponseHeaders().set("Content-Type", "application/json; charset=utf-8");
        request.getResponseHeaders().set("Cache-Control", "no-store");
        request.sendResponseHeaders(status, bytes.length);
        request.getResponseBody().write(bytes);
    }

    private static String requireNumber(String value, String field, int limit) {
        if (value == null || value.length() > limit || !value.matches("[A-Za-z0-9][A-Za-z0-9_-]*")) {
            throw new BadRequest(field + " must start with a letter or digit and contain only letters, digits, '_' or '-'");
        }
        return value;
    }

    private static void requireText(String value, String field) {
        if (value == null || value.isBlank()) throw new BadRequest(field + " is required");
    }

    private static String applicationId(String number) {
        return "application-" + number;
    }

    private static final class BadRequest extends RuntimeException {
        BadRequest(String message) { super(message); }
    }
}
