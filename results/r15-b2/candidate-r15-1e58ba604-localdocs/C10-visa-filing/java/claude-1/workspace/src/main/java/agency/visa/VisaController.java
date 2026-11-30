package agency.visa;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import io.superdurable.dex.*;
import io.superdurable.dex.exceptions.*;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.Executors;

/**
 * Minimal controller: starts applications, triggers the traveler's pickup choice, and reads state.
 *
 * <pre>
 * POST /applications                      {"applicationNumber","traveler","documents":[]}  -> start
 * GET  /applications/{n}                  current state
 * GET  /applications/{n}/watch?since=R    long-poll: returns once revision &gt; R (or after ~25s)
 * GET  /applications/{n}/events           server-sent events: state on every change
 * POST /applications/{n}/pickup-slot      {"slot":"..."}
 * </pre>
 */
public class VisaController {
    private final VisaApplicationFlow flow;
    private final Client client;
    private final ObjectMapper mapper = new ObjectMapper();

    public VisaController(VisaApplicationFlow flow, Client client) {
        this.flow = flow;
        this.client = client;
    }

    // ---- operations ----

    /** Idempotent: repeating a start for the same application number returns the same run. */
    public String start(ApplicationRequest request) {
        StartFlowOptions.Builder options = StartFlowOptions.newBuilder()
                .timeout(applicationLimit())
                .requestId("start-" + request.applicationNumber())
                .ignoreAlreadyStarted(true);
        flow.initialState(options, request);
        return client.startFlow(flow, VisaApplicationFlow.flowIdFor(request.applicationNumber()), request, options.build());
    }

    /** 14 days; VISA_APPLICATION_LIMIT_SECONDS shortens it for local testing only. */
    private static Duration applicationLimit() {
        String override = System.getenv("VISA_APPLICATION_LIMIT_SECONDS");
        return override == null ? VisaApplicationFlow.APPLICATION_LIMIT : Duration.ofSeconds(Long.parseLong(override));
    }

    public ApplicationState read(String applicationNumber) {
        String flowId = VisaApplicationFlow.flowIdFor(applicationNumber);
        AttributeValues v = client.getAttributes(flowId, flow.status, flow.checkStatus, flow.caseNumber,
                flow.pickupSlot, flow.revision);
        String status = v.get(flow.status).orElse("unknown");
        return new ApplicationState(applicationNumber, status, v.get(flow.checkStatus).orElse(null),
                v.get(flow.caseNumber).orElse(null), v.get(flow.pickupSlot).orElse(null),
                v.get(flow.revision).orElse(0L), isFinished(status));
    }

    static boolean isFinished(String status) {
        return switch (status) {
            case VisaApplicationFlow.PICKUP_SCHEDULED, VisaApplicationFlow.REFUSED,
                    VisaApplicationFlow.SUBMISSION_FAILED, VisaApplicationFlow.CHECK_OVERDUE,
                    VisaApplicationFlow.EXPIRED -> true;
            default -> false;
        };
    }

    /** Returns the current state once its revision is newer than {@code since}, or after the timeout. */
    public ApplicationState awaitChange(String applicationNumber, long since, Duration timeout) {
        ApplicationState current = read(applicationNumber);
        if (current.revision() > since || current.finished()) {
            return current;
        }
        try {
            client.waitForAttributeMatch(VisaApplicationFlow.flowIdFor(applicationNumber), flow.revision,
                    AttributeMatch.greaterThan(since),
                    WaitForAttributeOptions.newBuilder().requestTimeout(timeout).build());
        } catch (RequestTimeoutException | FlowNotActiveOrNotFoundException ignored) {
            // timed out, or the run closed meanwhile: either way report what is committed
        }
        return read(applicationNumber);
    }

    public void choosePickupSlot(String applicationNumber, String slot) {
        VisaApplicationFlow stub = client.newRpcStub(VisaApplicationFlow.class,
                VisaApplicationFlow.flowIdFor(applicationNumber));
        client.invokeRPC(stub::choosePickupSlot, slot);
    }

    // ---- HTTP ----

    public HttpServer serve(int port) throws IOException {
        HttpServer server = HttpServer.create(new InetSocketAddress("127.0.0.1", port), 0);
        server.setExecutor(Executors.newCachedThreadPool());
        server.createContext("/applications", this::route);
        server.start();
        return server;
    }

    private void route(HttpExchange ex) throws IOException {
        try {
            String[] p = ex.getRequestURI().getPath().split("/");
            // ["", "applications", n?, action?]
            String method = ex.getRequestMethod();
            if (p.length == 2 && method.equals("POST")) {
                ApplicationRequest req = mapper.readValue(ex.getRequestBody(), ApplicationRequest.class);
                if (req.applicationNumber() == null || req.applicationNumber().isBlank()
                        || req.traveler() == null || req.traveler().isBlank()) {
                    send(ex, 400, Map.of("error", "applicationNumber and traveler are required"));
                    return;
                }
                String runId = start(req);
                send(ex, 202, Map.of("applicationNumber", req.applicationNumber(), "runId", runId));
            } else if (p.length == 3 && method.equals("GET")) {
                send(ex, 200, read(p[2]));
            } else if (p.length == 4 && method.equals("GET") && p[3].equals("watch")) {
                long since = Long.parseLong(query(ex, "since", "-1"));
                send(ex, 200, awaitChange(p[2], since, Duration.ofSeconds(25)));
            } else if (p.length == 4 && method.equals("GET") && p[3].equals("events")) {
                events(ex, p[2]);
            } else if (p.length == 4 && method.equals("POST") && p[3].equals("pickup-slot")) {
                Map<?, ?> body = mapper.readValue(ex.getRequestBody(), Map.class);
                choosePickupSlot(p[2], (String) body.get("slot"));
                send(ex, 202, Map.of("accepted", true));
            } else {
                send(ex, 404, Map.of("error", "not found"));
            }
        } catch (FlowNotFoundException e) {
            send(ex, 404, Map.of("error", "application not found"));
        } catch (WorkerInvocationException | FlowNotActiveOrNotFoundException | FlowClosingException
                | RpcLockConflictException e) {
            send(ex, 409, Map.of("error", String.valueOf(e.getMessage())));
        } catch (IllegalArgumentException | com.fasterxml.jackson.core.JsonProcessingException e) {
            send(ex, 400, Map.of("error", String.valueOf(e.getMessage())));
        } catch (RuntimeException e) {
            send(ex, 500, Map.of("error", String.valueOf(e)));
        }
    }

    private void events(HttpExchange ex, String applicationNumber) throws IOException {
        ex.getResponseHeaders().add("Content-Type", "text/event-stream");
        ex.getResponseHeaders().add("Cache-Control", "no-cache");
        ex.sendResponseHeaders(200, 0);
        long since = -1;
        try (OutputStream out = ex.getResponseBody()) {
            while (true) {
                ApplicationState s = awaitChange(applicationNumber, since, Duration.ofSeconds(25));
                if (s.revision() > since) {
                    since = s.revision();
                    out.write(("data: " + mapper.writeValueAsString(s) + "\n\n").getBytes(StandardCharsets.UTF_8));
                } else {
                    out.write(": keepalive\n\n".getBytes(StandardCharsets.UTF_8));
                }
                out.flush();
                if (s.finished()) {
                    return;
                }
            }
        } catch (IOException clientGone) {
            // viewer disconnected
        }
    }

    private static String query(HttpExchange ex, String key, String dflt) {
        String q = ex.getRequestURI().getQuery();
        if (q != null) {
            for (String kv : q.split("&")) {
                if (kv.startsWith(key + "=")) {
                    return kv.substring(key.length() + 1);
                }
            }
        }
        return dflt;
    }

    private void send(HttpExchange ex, int code, Object body) throws IOException {
        byte[] bytes = mapper.writeValueAsBytes(body);
        ex.getResponseHeaders().add("Content-Type", "application/json");
        ex.sendResponseHeaders(code, bytes.length);
        try (OutputStream out = ex.getResponseBody()) {
            out.write(bytes);
        }
    }

    public static void main(String[] args) throws Exception {
        String dex = Optional.ofNullable(System.getenv("DEX_SERVER_ADDRESS")).orElse("127.0.0.1:8801");
        int port = Integer.parseInt(Optional.ofNullable(System.getenv("PORT")).orElse("8080"));
        VisaApplicationFlow flow = new VisaApplicationFlow(Services.fromEnvironment());
        DexRuntime runtime = DexRuntime.start(dex, Files.createTempDirectory("visa-cache").toString(),
                List.<Flow<?>>of(flow));
        VisaController controller = new VisaController(flow, runtime.client());
        HttpServer server = controller.serve(port);
        System.out.println("visa controller listening on 127.0.0.1:" + port);
        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            server.stop(1);
            try {
                runtime.close();
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        }));
        runtime.workerResult().get();
    }
}
